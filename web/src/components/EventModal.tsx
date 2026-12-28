import { useEffect, useMemo, useRef, useState } from "react";
import { fetchJson } from "../lib/api";
import { useFramePreloader } from "../lib/useFramePreloader";

interface DetectedObject {
  x: number;
  y: number;
  w: number;
  h: number;
  name: string;
  prob: number;
  idx: number;
  reviewed?: boolean;
  reviewedAs?: string;
}

interface Frame {
  pid: number;
  ts: string;
  thumb_url: string;
  objects: DetectedObject[];
}

// 10.10, Sid ("deux vidéos côte à côte... avec les incrustations aussi"):
// the dense Reolink "chatiere" sequence for the same event - no `pid`/
// correction fields, it's a read-only comparison view, not a reviewable
// dataset like the flap's own photos.
interface ReolinkFrame {
  ts: string;
  url: string;
  filename: string;
  objects: DetectedObject[];
}

// 08.10, Sid ("j'ai tagué une image pour indiquer une proie... je sais pas
// s'il manque un bouton pour valider"): confirmed via the server logs - no
// POST ever arrived, because this component never had the manual
// draw-a-missed-detection feature at all, only PictureDetail.tsx (the
// Photos grid) did. Same /app-api/v1/pictures/{pid}/add-detection endpoint
// works here unchanged - a frame's `pid` is the same photo id either way.
interface EventData {
  block_id: number;
  fps: number;
  fallback_mode: boolean;
  overlay_initial: boolean;
  mouse_threshold: number;
  correction_labels: string[];
  aspect: string | null;
  frames: Frame[];
  reolink_frames: ReolinkFrame[];
  reolink_fps: number;
}

// 11.10 (round 2), Sid ("les cameras sont toujours extremement en decalage
// quand je regarde les videos"): both `Frame.ts` and `ReolinkFrame.ts` are
// server-formatted "HH:MM:SS.d" (one decimal, see _format_frame_ts /
// _list_event_frames server-side - same convention for both, same day).
// Parses to seconds-since-midnight so playback can be driven by real
// elapsed time instead of a fixed per-frame interval.
function parseFrameTs(ts: string): number {
  const m = /^(\d{1,2}):(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/.exec(ts);
  if (!m) return 0;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

// Index of the last frame whose timestamp is <= target (clamped to 0) -
// "which frame was actually showing at this real moment".
function indexAtOrBefore(times: number[], target: number): number {
  let result = 0;
  for (let i = 0; i < times.length; i++) {
    if (times[i] <= target) result = i;
    else break;
  }
  return result;
}

const BUFFER_FRAMES = 6;

// 28.12: how much of what the Reolink saw before the flap camera woke up is
// played first. Its sequence can start minutes earlier (it also holds the
// passage just before this one) - the rest stays reachable with its slider.
const LEAD_IN_S = 10;

type PanelKey = "pi" | "reolink";

// Real times of both sequences, on one common scale in seconds. Handles a
// passage over midnight ("23:59:58" then "00:00:03").
function buildTimes(data: EventData | null): Record<PanelKey, number[]> {
  const HALF_DAY = 43200;
  let ref: number | null = null;
  const unwrap = (list: { ts: string }[]) =>
    list.map((f) => {
      let t = parseFrameTs(f.ts);
      if (ref !== null) {
        if (t - ref > HALF_DAY) t -= 2 * HALF_DAY;
        else if (ref - t > HALF_DAY) t += 2 * HALF_DAY;
      }
      ref = t;
      return t;
    });
  const pi = unwrap(data?.frames ?? []);
  ref = pi[0] ?? null;
  return { pi, reolink: unwrap(data?.reolink_frames ?? []) };
}

// Where the video starts: at the flap camera's first image, or a little
// before if the Reolink was already seeing something.
function videoStart(t: Record<PanelKey, number[]>): number {
  if (t.pi.length === 0) return t.reolink[0] ?? 0;
  const lead = t.reolink.find((x) => x >= t.pi[0] - LEAD_IN_S);
  return lead === undefined ? t.pi[0] : Math.min(lead, t.pi[0]);
}

// 26.12: shown over a panel while its current image is not there yet - no
// box, no time, no drawing on a picture that is not the right one.
// 28.12: also while its camera has not started yet at the time shown by the
// other one.
function FrameNotice({ state, startsAt }: { state: "loading" | "ok" | "error"; startsAt: string | null }) {
  if (state === "ok" && !startsAt) return null;
  return (
    <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/60 text-sm text-white/70">
      {startsAt
        ? `Commence à ${startsAt.split(".")[0]}`
        : state === "error"
          ? "Image indisponible"
          : "Chargement de l'image…"}
    </div>
  );
}

// 07.10, Sid ("avant j'avais la loupe et ça me donnait la vidéo et
// maintenant j'ai juste un instantané... c'est important ça" / "la vidéo
// complète avec une petite icône de film et... la version photo par photo
// avec l'incrustation"): real restoration of event_modal.py's multi-frame
// player + detection overlays + corrections, with two entry points into the
// same component - "video" (autoplay, overlay off) and "photo" (paused,
// overlay on) - rather than two separate implementations.
export default function EventModal({
  blockId,
  mode,
  onClose,
  onDeleted,
}: {
  blockId: number;
  mode: "video" | "photo";
  onClose: () => void;
  onDeleted?: () => void;
}) {
  const [data, setData] = useState<EventData | null>(null);
  const [index, setIndex] = useState(0);
  const [playing, setPlaying] = useState(mode === "video");
  const [overlayOn, setOverlayOn] = useState(true);
  // 11.10 (round 2), Sid ("une correction globale en plus par bloc tant
  // pour reolink que pour pi"): one action applied to every cat-identity
  // detection across the whole block at once (never Prey - see the server-
  // side endpoints' own comments), instead of confirming/correcting each
  // noisy frame one at a time. `bulkTarget` picks which panel's popover is
  // open; the two panels already have separate pid/filename-keyed storage
  // server-side (detection_feedback DB rows vs JSON sidecars), so this
  // stays two small endpoints rather than one shared one.
  const [bulkTarget, setBulkTarget] = useState<"pi" | "reolink" | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  // 10.10, Sid ("deux vidéos côte à côte") / 28.12 ("corrige comme tu peux
  // si tu y arrives" - ~35 s between the two cameras): both panels used to
  // start on their own first image, although one camera often starts well
  // before the other - that head start then stayed between them for the
  // whole playback. They now share one clock: play/pause, slider and ⏮/⏭ of
  // either panel bring the other one to the same real moment.
  const [reolinkIndex, setReolinkIndex] = useState(0);
  // A panel whose camera has not started yet at the current moment (by more
  // than a second - below that, its first image is close enough to show).
  const [early, setEarly] = useState<Record<PanelKey, boolean>>({ pi: false, reolink: false });
  const [reolinkOverlayOn, setReolinkOverlayOn] = useState(true);
  const [activeObject, setActiveObject] = useState<DetectedObject | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  // 07.11, Sid ("ca doit juste être le text... quand je clique sur prey ca
  // met le message de l'image") - un message de confirmation/erreur restait
  // affiché indéfiniment tant qu'aucune autre action ne le remplaçait,
  // donnant l'impression trompeuse qu'un simple clic sur une boîte avait
  // redéclenché l'envoi. S'efface tout seul après quelques secondes.
  useEffect(() => {
    if (!message) return;
    const t = window.setTimeout(() => setMessage(null), 4000);
    return () => window.clearTimeout(t);
  }, [message]);
  const [drawing, setDrawing] = useState(false);
  const [draft, setDraft] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const imgWrapRef = useRef<HTMLDivElement | null>(null);
  const dragStart = useRef<{ x: number; y: number } | null>(null);
  // 10.10, Sid ("il faut me donner les outils de correction/modification
  // d'incrustation pour reolink"): same confirm/correct/false-positive +
  // draw workflow as the main panel, mirrored with its own state - the
  // reolink frame has no DB `pid`, corrections key on its filename instead
  // (see correctReolink/saveReolinkDraft below).
  const [activeReolinkObject, setActiveReolinkObject] = useState<DetectedObject | null>(null);
  const [reolinkDrawing, setReolinkDrawing] = useState(false);
  const [reolinkDraft, setReolinkDraft] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const reolinkImgWrapRef = useRef<HTMLDivElement | null>(null);
  const reolinkDragStart = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    fetchJson<EventData>(`/app-api/v1/events/${blockId}`)
      .then((d) => {
        setData(d);
        // 07.10, Sid ("le bouton pour voir les incrustations pourrait être
        // activé par défaut ?"): overlay_initial already reflects Sid's own
        // SHOW_IMAGES_WITH_OVERLAY setting (+ fallback-mode safety), no
        // reason to still force it off in video mode specifically.
        setOverlayOn(d.overlay_initial);
        const t = buildTimes(d);
        clockRef.current = mode === "video" ? videoStart(t) : (t.pi[0] ?? t.reolink[0] ?? 0);
        showClock(t);
      })
      .catch(() => setMessage("Échec du chargement."));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [blockId]);

  const frameUrls = useMemo(() => (data?.frames ?? []).map((f) => f.thumb_url), [data]);
  const reolinkUrls = useMemo(() => (data?.reolink_frames ?? []).map((f) => f.url), [data]);
  const images = useFramePreloader(frameUrls, index);
  const reolinkImages = useFramePreloader(reolinkUrls, reolinkIndex);

  // 11.10 (round 2), Sid ("les cameras sont toujours extremement en
  // decalage quand je regarde les videos"): playback is driven by real
  // elapsed time against each frame's own `ts`, not by a fixed interval per
  // frame - real captures aren't evenly spaced (tight bursts, then gaps),
  // so each panel "holds" a frame until its next frame's real timestamp.
  // 26.12: one loop for both panels. The clock only advances when every
  // panel has the image it is about to show; otherwise both wait, so that a
  // slow connection can't shift one against the other.
  const times = useMemo(() => buildTimes(data), [data]);
  const clockRef = useRef(0);

  // Brings the panels to the images of the current moment. `except` is a
  // panel already placed by hand on an exact image, or one being corrected.
  const showClock = (t: Record<PanelKey, number[]>, except: PanelKey[] = []) => {
    const clock = clockRef.current;
    const isEarly = (key: PanelKey) => t[key].length > 0 && clock < t[key][0] - 1;
    if (!except.includes("pi")) setIndex(indexAtOrBefore(t.pi, clock));
    if (!except.includes("reolink")) setReolinkIndex(indexAtOrBefore(t.reolink, clock));
    setEarly((e) => {
      const next = {
        pi: !except.includes("pi") && isEarly("pi"),
        reolink: !except.includes("reolink") && isEarly("reolink"),
      };
      return e.pi === next.pi && e.reolink === next.reolink ? e : next;
    });
  };

  useEffect(() => {
    if (!playing || !data) return;
    const panels = [
      { times: times.pi, isSettled: images.isSettled },
      { times: times.reolink, isSettled: reolinkImages.isSettled },
    ].filter((p) => p.times.length > 0);
    const end = Math.max(...panels.map((p) => p.times[p.times.length - 1]));

    let lastWallMs = Date.now();
    // Once stopped for a missing image, a few frames are gathered before
    // going on, instead of stopping again at each one.
    let ahead = BUFFER_FRAMES;
    const timer = window.setInterval(() => {
      const now = Date.now();
      // Capped: a phone put to sleep must not come back minutes further on.
      const dt = Math.min((now - lastWallMs) / 1000, 1);
      lastWallMs = now;
      const clock = clockRef.current + dt;
      const canShow = panels.every((p) => {
        const target = indexAtOrBefore(p.times, clock);
        for (let i = target; i <= Math.min(target + ahead, p.times.length - 1); i++) {
          if (!p.isSettled(i)) return false;
        }
        return true;
      });
      if (!canShow) {
        ahead = BUFFER_FRAMES;
        return;
      }
      ahead = 0;
      clockRef.current = clock;
      showClock(times);
      if (clock >= end) setPlaying(false);
    }, 80);
    return () => window.clearInterval(timer);
  }, [playing, data, times, images.isSettled, reolinkImages.isSettled]);

  const togglePlay = () => {
    if (playing) {
      setPlaying(false);
      return;
    }
    // A correction in progress belongs to the image on screen.
    setActiveObject(null);
    setActiveReolinkObject(null);
    setDrawing(false);
    setDraft(null);
    setReolinkDrawing(false);
    setReolinkDraft(null);
    if (clockRef.current >= Math.max(...times.pi, ...times.reolink)) clockRef.current = videoStart(times);
    setPlaying(true);
  };

  // One image chosen by hand in a panel: the other one follows to the same
  // moment, unless a correction is being made on it.
  const showImage = (key: PanelKey, i: number) => {
    setPlaying(false);
    clockRef.current = times[key][i] ?? clockRef.current;
    if (key === "pi") {
      setIndex(i);
      setActiveObject(null);
    } else {
      setReolinkIndex(i);
      setActiveReolinkObject(null);
    }
    const except: PanelKey[] = [key];
    if (key === "pi" && (activeReolinkObject || reolinkDrawing)) except.push("reolink");
    if (key === "reolink" && (activeObject || drawing)) except.push("pi");
    showClock(times, except);
  };

  const frame = data?.frames[index];
  const reolinkFrame = data?.reolink_frames[reolinkIndex];

  // 07.10, Sid ("il manque toujours la barre en dessous... ça indique sur
  // la vidéo quand il y a des incrustations"): the old event-modal.js drew
  // a two-lane marker strip under the scrubber (prey detections above,
  // other detections below) so you could see at a glance where in the
  // event something was flagged, without scrubbing frame by frame. Same
  // run-length-encoding logic as _buildMarkerSegments, same colors as
  // styles.css's --kh-scrubber-marker-* custom properties.
  // 10.10, Sid ("tu peux mettre ça aussi sous reolink?"): extracted so the
  // Reolink panel's scrubber gets the same prey/other marker strip as the
  // main one, from its own (sparser) frame list.
  type Seg = { start: number; end: number; lane: "prey" | "other"; kind: string };
  function buildMarkerSegments(
    objFrames: { objects: DetectedObject[] }[],
    mouseThreshold: number
  ): Seg[] {
    const segs: Seg[] = [];
    let preyStart = -1,
      preyEnd = -1,
      preyKind = "";
    let otherStart = -1,
      otherEnd = -1,
      otherOn = false;
    objFrames.forEach((f, i) => {
      let preyMaxProb: number | null = null;
      let hasOther = false;
      f.objects.forEach((obj) => {
        const nameL = obj.name.toLowerCase();
        if (nameL === "false-accept") return;
        if (nameL === "prey" || nameL === "beute") {
          preyMaxProb = preyMaxProb === null ? obj.prob : Math.max(preyMaxProb, obj.prob);
        } else if (nameL) {
          hasOther = true;
        }
      });
      const hasPrey = preyMaxProb !== null;
      const preyStrong = hasPrey && (preyMaxProb ?? 0) >= (mouseThreshold ?? 50);
      const thisPreyKind = hasPrey ? (preyStrong ? "prey-strong" : "prey-soft") : "";

      if (!thisPreyKind) {
        if (preyKind) segs.push({ start: preyStart, end: preyEnd, lane: "prey", kind: preyKind });
        preyKind = "";
      } else if (thisPreyKind === preyKind && i === preyEnd + 1) {
        preyEnd = i;
      } else {
        if (preyKind) segs.push({ start: preyStart, end: preyEnd, lane: "prey", kind: preyKind });
        preyKind = thisPreyKind;
        preyStart = i;
        preyEnd = i;
      }

      if (!hasOther) {
        if (otherOn) segs.push({ start: otherStart, end: otherEnd, lane: "other", kind: "other" });
        otherOn = false;
      } else if (otherOn && i === otherEnd + 1) {
        otherEnd = i;
      } else {
        if (otherOn) segs.push({ start: otherStart, end: otherEnd, lane: "other", kind: "other" });
        otherOn = true;
        otherStart = i;
        otherEnd = i;
      }
    });
    if (preyKind) segs.push({ start: preyStart, end: preyEnd, lane: "prey", kind: preyKind });
    if (otherOn) segs.push({ start: otherStart, end: otherEnd, lane: "other", kind: "other" });
    return segs;
  }

  const markerSegments =
    data && data.frames.length > 1 ? buildMarkerSegments(data.frames, data.mouse_threshold ?? 50) : [];
  const reolinkMarkerSegments =
    data && data.reolink_frames.length > 1 ? buildMarkerSegments(data.reolink_frames, data.mouse_threshold ?? 50) : [];

  const SEG_COLOR: Record<string, string> = {
    "prey-strong": "#ef4444",
    "prey-soft": "#fca5a5",
    other: "#22c55e",
  };

  const step = (key: PanelKey, by: 1 | -1) => {
    const n = times[key].length;
    if (n > 0) showImage(key, ((key === "pi" ? index : reolinkIndex) + by + n) % n);
  };

  const correct = async (
    obj: DetectedObject,
    action: "confirm" | "false_positive" | "correct",
    correctedName?: string
  ) => {
    if (!frame) return;
    try {
      await fetchJson(`/app-api/v1/events/${blockId}/correction`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pid: frame.pid, idx: obj.idx, action, correctedName }),
      });
      setData((d) => {
        if (!d) return d;
        const frames = d.frames.map((f) =>
          f.pid !== frame.pid
            ? f
            : {
                ...f,
                objects: f.objects.map((o) =>
                  o.idx !== obj.idx
                    ? o
                    : {
                        ...o,
                        reviewed: true,
                        reviewedAs:
                          action === "confirm" ? o.name : action === "false_positive" ? "none" : correctedName,
                      }
                ),
              }
        );
        return { ...d, frames };
      });
      setActiveObject(null);
    } catch {
      setMessage("Échec de l'enregistrement de la correction.");
    }
  };

  // 11.10 (round 2), Sid ("une correction globale en plus par bloc"): a
  // bulk action touches every cat-identity detection across every frame of
  // the panel, not just one object - re-fetching the whole event afterward
  // is simpler and more reliable than hand-patching every affected frame's
  // local state the way `correct`/`correctReolink` do for a single object.
  const correctBulk = async (action: "confirm" | "false_positive" | "correct", correctedName?: string) => {
    if (!bulkTarget) return;
    setBulkBusy(true);
    try {
      const path = bulkTarget === "pi" ? "correction/bulk" : "reolink-correction/bulk";
      const result = await fetchJson<{ ok: boolean; applied: number }>(`/app-api/v1/events/${blockId}/${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, correctedName }),
      });
      const fresh = await fetchJson<EventData>(`/app-api/v1/events/${blockId}`);
      setData(fresh);
      setMessage(`${result.applied} détection(s) corrigée(s) pour tout le bloc.`);
      setBulkTarget(null);
    } catch {
      setMessage("Échec de la correction groupée.");
    } finally {
      setBulkBusy(false);
    }
  };

  // 05.11, Sid ("je corrige dans parcours, j'envoie vers paws reviews et
  // hop j'envoie à l'entrainement en 4 clics") - même endpoint que
  // PictureDetail.tsx (Photos), mais confirmed=true : une frame envoyée
  // depuis Parcours a déjà été regardée et corrigée ici, elle n'a plus
  // besoin de repasser par la file "pending" de Paws Review. Pas
  // d'équivalent côté Reolink pour l'instant (pas de photo_id en base
  // pour ces frames, mécanisme d'ingestion séparé) - bouton visible côté
  // Pi uniquement.
  const sendToPawsReview = async () => {
    if (!frame) return;
    setBusy(true);
    try {
      const result = await fetchJson<{ action: string }>(
        `/app-api/v1/pictures/${frame.pid}/send-to-paws-review?confirmed=true`,
        { method: "POST" }
      );
      setMessage(
        result.action === "updated"
          ? "Mise à jour envoyée vers Paws Review (validée)."
          : "Envoyée vers Paws Review (validée)."
      );
    } catch {
      setMessage("Échec de l'envoi vers Paws Review.");
    } finally {
      setBusy(false);
    }
  };

  // 05.11, Sid ("tant coté HK que reo") - miroir côté Reolink, pas de pid
  // DB ici (voir correctReolink) donc on passe le filename, le serveur lit
  // le sidecar JSON directement.
  const sendReolinkToPawsReview = async () => {
    if (!reolinkFrame) return;
    setBusy(true);
    try {
      const result = await fetchJson<{ action: string }>(
        `/app-api/v1/events/${blockId}/reolink-send-to-paws-review?filename=${encodeURIComponent(reolinkFrame.filename)}&confirmed=true`,
        { method: "POST" }
      );
      setMessage(
        result.action === "updated"
          ? "Mise à jour envoyée vers Paws Review (validée)."
          : "Envoyée vers Paws Review (validée)."
      );
    } catch {
      setMessage("Échec de l'envoi vers Paws Review.");
    } finally {
      setBusy(false);
    }
  };

  const pctFromEvent = (e: React.PointerEvent) => {
    const rect = imgWrapRef.current?.getBoundingClientRect();
    if (!rect) return { x: 0, y: 0 };
    return {
      x: Math.min(100, Math.max(0, ((e.clientX - rect.left) / rect.width) * 100)),
      y: Math.min(100, Math.max(0, ((e.clientY - rect.top) / rect.height) * 100)),
    };
  };

  const onPointerDown = (e: React.PointerEvent) => {
    if (!drawing || images.state !== "ok") return;
    const p = pctFromEvent(e);
    dragStart.current = p;
    setDraft({ x: p.x, y: p.y, w: 0, h: 0 });
    (e.target as Element).setPointerCapture(e.pointerId);
  };

  const onPointerMove = (e: React.PointerEvent) => {
    if (!drawing || !dragStart.current) return;
    const p = pctFromEvent(e);
    const x = Math.min(dragStart.current.x, p.x);
    const y = Math.min(dragStart.current.y, p.y);
    setDraft({ x, y, w: Math.abs(p.x - dragStart.current.x), h: Math.abs(p.y - dragStart.current.y) });
  };

  const onPointerUp = () => {
    dragStart.current = null;
  };

  const saveDraft = async (label: string) => {
    if (!draft || !frame || draft.w < 1 || draft.h < 1) {
      setDraft(null);
      setDrawing(false);
      return;
    }
    setBusy(true);
    try {
      const result = await fetchJson<{ idx: number }>(`/app-api/v1/pictures/${frame.pid}/add-detection`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ x: draft.x, y: draft.y, width: draft.w, height: draft.h, label }),
      });
      setData((d) => {
        if (!d) return d;
        const frames = d.frames.map((f) =>
          f.pid !== frame.pid
            ? f
            : {
                ...f,
                objects: [
                  ...f.objects,
                  {
                    idx: result.idx,
                    name: label,
                    prob: 0,
                    x: draft.x,
                    y: draft.y,
                    w: draft.w,
                    h: draft.h,
                    reviewed: true,
                    reviewedAs: label,
                  },
                ],
              }
        );
        return { ...d, frames };
      });
      setOverlayOn(true);
    } catch {
      setMessage("Échec de l'ajout.");
    } finally {
      setBusy(false);
      setDraft(null);
      setDrawing(false);
    }
  };

  // 10.10, Sid ("il faut me donner les outils de correction/modification
  // d'incrustation pour reolink"): mirrors correct/pctFromEvent/onPointer*/
  // saveDraft above, keyed on the reolink frame's filename instead of a DB
  // pid (see the new /reolink-correction and /reolink-add-detection routes).
  const correctReolink = async (
    obj: DetectedObject,
    action: "confirm" | "false_positive" | "correct",
    correctedName?: string
  ) => {
    if (!reolinkFrame) return;
    try {
      await fetchJson(`/app-api/v1/events/${blockId}/reolink-correction`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ filename: reolinkFrame.filename, idx: obj.idx, action, correctedName }),
      });
      setData((d) => {
        if (!d) return d;
        const reolink_frames = d.reolink_frames.map((f) =>
          f.filename !== reolinkFrame.filename
            ? f
            : {
                ...f,
                objects: f.objects.map((o) =>
                  o.idx !== obj.idx
                    ? o
                    : {
                        ...o,
                        reviewed: true,
                        reviewedAs:
                          action === "confirm" ? o.name : action === "false_positive" ? "none" : correctedName,
                      }
                ),
              }
        );
        return { ...d, reolink_frames };
      });
      setActiveReolinkObject(null);
    } catch {
      setMessage("Échec de l'enregistrement de la correction.");
    }
  };

  const pctFromReolinkEvent = (e: React.PointerEvent) => {
    const rect = reolinkImgWrapRef.current?.getBoundingClientRect();
    if (!rect) return { x: 0, y: 0 };
    return {
      x: Math.min(100, Math.max(0, ((e.clientX - rect.left) / rect.width) * 100)),
      y: Math.min(100, Math.max(0, ((e.clientY - rect.top) / rect.height) * 100)),
    };
  };

  const onReolinkPointerDown = (e: React.PointerEvent) => {
    if (!reolinkDrawing || reolinkImages.state !== "ok") return;
    const p = pctFromReolinkEvent(e);
    reolinkDragStart.current = p;
    setReolinkDraft({ x: p.x, y: p.y, w: 0, h: 0 });
    (e.target as Element).setPointerCapture(e.pointerId);
  };

  const onReolinkPointerMove = (e: React.PointerEvent) => {
    if (!reolinkDrawing || !reolinkDragStart.current) return;
    const p = pctFromReolinkEvent(e);
    const x = Math.min(reolinkDragStart.current.x, p.x);
    const y = Math.min(reolinkDragStart.current.y, p.y);
    setReolinkDraft({
      x,
      y,
      w: Math.abs(p.x - reolinkDragStart.current.x),
      h: Math.abs(p.y - reolinkDragStart.current.y),
    });
  };

  const onReolinkPointerUp = () => {
    reolinkDragStart.current = null;
  };

  const saveReolinkDraft = async (label: string) => {
    if (!reolinkDraft || !reolinkFrame || reolinkDraft.w < 1 || reolinkDraft.h < 1) {
      setReolinkDraft(null);
      setReolinkDrawing(false);
      return;
    }
    setBusy(true);
    try {
      const result = await fetchJson<{ idx: number }>(`/app-api/v1/events/${blockId}/reolink-add-detection`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          filename: reolinkFrame.filename,
          x: reolinkDraft.x,
          y: reolinkDraft.y,
          width: reolinkDraft.w,
          height: reolinkDraft.h,
          label,
        }),
      });
      setData((d) => {
        if (!d) return d;
        const reolink_frames = d.reolink_frames.map((f) =>
          f.filename !== reolinkFrame.filename
            ? f
            : {
                ...f,
                objects: [
                  ...f.objects,
                  {
                    idx: result.idx,
                    name: label,
                    prob: 0,
                    x: reolinkDraft.x,
                    y: reolinkDraft.y,
                    w: reolinkDraft.w,
                    h: reolinkDraft.h,
                    reviewed: true,
                    reviewedAs: label,
                  },
                ],
              }
        );
        return { ...d, reolink_frames };
      });
      setReolinkOverlayOn(true);
    } catch {
      setMessage("Échec de l'ajout.");
    } finally {
      setBusy(false);
      setReolinkDraft(null);
      setReolinkDrawing(false);
    }
  };

  const doDelete = async () => {
    setBusy(true);
    try {
      await fetchJson(`/app-api/v1/events/${blockId}`, { method: "DELETE" });
      onDeleted?.();
      onClose();
    } catch {
      setMessage("Échec de la suppression.");
      setBusy(false);
    }
  };

  return (
    <div
      className="kh-photo-lightbox-backdrop fixed inset-0 z-50 flex items-center justify-center bg-black/90 p-2"
      style={{ touchAction: "pan-y" }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className={`flex max-h-full w-full flex-col overflow-hidden rounded-xl bg-neutral-950 ${
          data && data.reolink_frames.length > 0 ? "max-w-lg sm:max-w-3xl" : "max-w-lg"
        }`}
      >
        {/* 10.10, Sid ("deux vidéos côte à côte"): stacked on mobile
            (her primary device - a half-width panel there would be too
            small to read), side by side from sm: up. */}
        <div className="flex flex-col overflow-y-auto sm:flex-row">
        <div className="flex w-full shrink-0 flex-col sm:w-1/2">
        {/* Picture + overlay */}
        <div
          ref={imgWrapRef}
          className="relative mx-auto w-full touch-none bg-black"
          style={{ aspectRatio: data?.aspect ?? "4 / 3" }}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
        >
          {!data && (
            <div className="flex h-full items-center justify-center text-white/60">Chargement…</div>
          )}
          {frame && (
            <>
              <img src={frame.thumb_url} alt="" decoding="sync" className="h-full w-full object-contain" />
              <FrameNotice state={images.state} startsAt={early.pi ? frame.ts : null} />
              {overlayOn &&
                images.state === "ok" &&
                !early.pi &&
                !data?.fallback_mode &&
                frame.objects.map((obj) => {
                  // 07.10, Sid ("avant j'avais... vert quand c'était un chat
                  // et rouge/orange selon le pourcentage de certitude"):
                  // exact colors from the old www/event-modal.js
                  // (_renderOverlay) - green for anything that isn't prey,
                  // light red for a weak prey guess, solid red once it
                  // crosses mouseThreshold (the same threshold the backend
                  // uses to decide whether to actually block the cat).
                  const isPrey = obj.name.toLowerCase() === "prey" || obj.name.toLowerCase() === "beute";
                  const preyStrong = isPrey && obj.prob >= (data?.mouse_threshold ?? 50);
                  const color =
                    isPrey && !preyStrong
                      ? "rgb(252, 165, 165)"
                      : isPrey
                        ? "rgb(255, 0, 0)"
                        : "rgb(0, 180, 0)";
                  let label = `${obj.name} (${Math.round(obj.prob)}%)`;
                  if (obj.reviewed) {
                    if (!obj.reviewedAs || obj.reviewedAs === "none") label = `✗ ${label}`;
                    else if (obj.reviewedAs !== obj.name) label = `✓ ${label} → ${obj.reviewedAs}`;
                    else label = `✓ ${label}`;
                  }
                  return (
                    <button
                      key={obj.idx}
                      onClick={() => {
                        if (drawing) return;
                        setPlaying(false);
                        setActiveObject(obj);
                        setMessage(null);
                      }}
                      className="absolute text-left"
                      style={{
                        left: `${obj.x}%`,
                        top: `${obj.y}%`,
                        width: `${obj.w}%`,
                        height: `${obj.h}%`,
                        border: `2px solid ${color}`,
                        backgroundColor: color.replace("rgb(", "rgba(").replace(")", ", 0.05)"),
                      }}
                    >
                      {/* 26.10, Sid ("l'étiquette au-dessus de la boîte et
                          pas dedans, ça masque le museau parfois") -
                          bottom-full (top de l'étiquette collé au bas de
                          cette positon = juste au-dessus de la boîte,
                          hors de la zone de détection) au lieu de top-1
                          (dans le coin haut de la boîte elle-même). */}
                      <span
                        className="absolute left-0 bottom-full mb-0.5 whitespace-nowrap rounded px-1 text-[0.65rem] font-medium text-white"
                        style={{ backgroundColor: color.replace("rgb(", "rgba(").replace(")", ", 0.85)") }}
                      >
                        {label}
                      </span>
                    </button>
                  );
                })}
              {frame.ts && images.state === "ok" && !early.pi && (
                <span className="absolute bottom-1 right-1 rounded bg-black/60 px-1.5 py-0.5 text-[0.7rem] text-white/80">
                  {frame.ts}
                </span>
              )}
              {draft && (
                <div
                  className="pointer-events-none absolute border-2 border-dashed border-white"
                  style={{ left: `${draft.x}%`, top: `${draft.y}%`, width: `${draft.w}%`, height: `${draft.h}%` }}
                />
              )}
            </>
          )}
          </div>

          {/* 10.10, Sid ("deux lecteurs vidéos identiques côte à côte"):
              label + scrubber + mini-toolbar, confined to this panel's own
              half - mirrors the Reolink panel's structure exactly instead
              of sharing one full-width scrubber/toolbar below both. */}
          <div className="px-2 pb-1 pt-1 text-center text-[0.65rem] text-white/50">Caméra interne (Kittyflap)</div>
          {/* Scrubber + detection-marker strip. 07.10, Sid ("la barre est
              trop petite et complètement masquée par la barre de progression
              quand elle avance"): overlaying the markers directly on top of
              the native range input let the slider's own thumb/track paint
              over them as it moved - now its own separate row underneath,
              thicker (6px/lane), never covered by anything. */}
          {data && data.frames.length > 1 && (
            <div className="px-2 pb-2">
              <input
                type="range"
                min={0}
                max={data.frames.length - 1}
                value={index}
                onChange={(e) => showImage("pi", Number(e.target.value))}
                className="w-full accent-white"
              />
              <div className="relative mt-1.5 h-[14px]">
                {markerSegments.map((seg, i) => {
                  const n = data.frames.length;
                  const pct = (idx: number) => (idx / Math.max(1, n - 1)) * 100;
                  const left = pct(seg.start);
                  const width = Math.max(0, pct(seg.end) - left);
                  const single = seg.start === seg.end;
                  return (
                    <div
                      key={i}
                      className="absolute h-[6px] rounded-full"
                      style={{
                        left: `${left.toFixed(4)}%`,
                        width: single ? "10px" : `${width.toFixed(4)}%`,
                        transform: single ? "translateX(-50%)" : undefined,
                        top: seg.lane === "prey" ? 0 : "8px",
                        backgroundColor: SEG_COLOR[seg.kind],
                      }}
                    />
                  );
                })}
              </div>
            </div>
          )}
          <div className="flex items-center justify-center gap-1 border-t border-white/10 p-2">
            <button onClick={() => step("pi", -1)} disabled={!data || data.frames.length <= 1} className="rounded-md bg-white/10 px-3 py-2 disabled:opacity-30">
              ⏮
            </button>
            <button
              onClick={togglePlay}
              disabled={!data || data.frames.length <= 1}
              className="rounded-md bg-white/10 px-3 py-2 disabled:opacity-30"
            >
              {playing ? "⏸" : "▶️"}
            </button>
            <button onClick={() => step("pi", 1)} disabled={!data || data.frames.length <= 1} className="rounded-md bg-white/10 px-3 py-2 disabled:opacity-30">
              ⏭
            </button>
            <button
              onClick={() => setOverlayOn((o) => !o)}
              disabled={data?.fallback_mode}
              className={`rounded-md px-3 py-2 disabled:opacity-30 ${overlayOn ? "bg-white/30" : "bg-white/10"}`}
              title="Afficher/masquer les détections"
            >
              🏷️
            </button>
            <button
              onClick={() => {
                if (early.pi) showImage("pi", 0);
                setDrawing((d) => !d);
                setDraft(null);
                setActiveObject(null);
                setPlaying(false);
              }}
              disabled={!frame}
              className={`rounded-md px-3 py-2 text-sm disabled:opacity-30 ${drawing ? "bg-white/30" : "bg-white/10"}`}
              title="Ajouter une détection manquée"
            >
              {drawing ? "✕ Dessin" : "✏️"}
            </button>
            <button
              onClick={() => {
                setBulkTarget("pi");
                setActiveObject(null);
                setDrawing(false);
              }}
              disabled={!data || data.frames.length === 0}
              className={`rounded-md px-3 py-2 text-sm disabled:opacity-30 ${bulkTarget === "pi" ? "bg-white/30" : "bg-white/10"}`}
              title="Corriger tout le bloc (caméra Pi)"
            >
              📦
            </button>
            <button
              onClick={sendToPawsReview}
              disabled={!frame || busy}
              className="rounded-md bg-white/10 px-3 py-2 text-sm disabled:opacity-30"
              title="Envoyer cette photo, déjà corrigée, vers Paws Review (validée)"
            >
              📤
            </button>
          </div>
        </div>

        {/* 10.10, Sid ("il faut me donner les outils de
            correction/modification d'incrustation pour reolink"): same
            click-a-box-to-correct + draw-a-missed-detection workflow as
            the main panel now, see correctReolink/saveReolinkDraft. */}
        {data && data.reolink_frames.length > 0 && (
          <div className="flex w-full shrink-0 flex-col border-t border-white/10 sm:w-1/2 sm:border-l sm:border-t-0">
            <div
              ref={reolinkImgWrapRef}
              className="relative mx-auto w-full touch-none bg-black"
              // 21.10, Sid ("les carrés soient aussi grand l'un que
              // l'autre") : était "16 / 9" - deviné sur l'ancienne
              // hypothèse 640x360 du décodage matériel (fausse, voir
              // HW_DECODE_HEIGHT dans watchdog.py). La vraie résolution
              // confirmée via gst-launch -v est 640x480 (4/3), comme le
              // panneau Kittyflap juste à côté - les deux cadres
              // s'affichent maintenant à une taille comparable au lieu
              // que celui-ci soit nettement plus bas/large.
              style={{ aspectRatio: "4 / 3" }}
              onPointerDown={onReolinkPointerDown}
              onPointerMove={onReolinkPointerMove}
              onPointerUp={onReolinkPointerUp}
            >
              {reolinkFrame ? (
                <>
                  <img src={reolinkFrame.url} alt="" decoding="sync" className="h-full w-full object-contain" />
                  <FrameNotice state={reolinkImages.state} startsAt={early.reolink ? reolinkFrame.ts : null} />
                  {reolinkOverlayOn &&
                    reolinkImages.state === "ok" &&
                    !early.reolink &&
                    reolinkFrame.objects.map((obj) => {
                      const isPrey = obj.name.toLowerCase() === "prey" || obj.name.toLowerCase() === "beute";
                      const preyStrong = isPrey && obj.prob >= (data?.mouse_threshold ?? 50);
                      const color =
                        isPrey && !preyStrong
                          ? "rgb(252, 165, 165)"
                          : isPrey
                            ? "rgb(255, 0, 0)"
                            : "rgb(0, 180, 0)";
                      let label = `${obj.name} (${Math.round(obj.prob)}%)`;
                      if (obj.reviewed) {
                        if (!obj.reviewedAs || obj.reviewedAs === "none") label = `✗ ${label}`;
                        else if (obj.reviewedAs !== obj.name) label = `✓ ${label} → ${obj.reviewedAs}`;
                        else label = `✓ ${label}`;
                      }
                      return (
                        <button
                          key={obj.idx}
                          onClick={() => {
                            if (reolinkDrawing) return;
                            setPlaying(false);
                            setActiveReolinkObject(obj);
                            setMessage(null);
                          }}
                          className="absolute text-left"
                          style={{
                            left: `${obj.x}%`,
                            top: `${obj.y}%`,
                            width: `${obj.w}%`,
                            height: `${obj.h}%`,
                            border: `2px solid ${color}`,
                            backgroundColor: color.replace("rgb(", "rgba(").replace(")", ", 0.05)"),
                          }}
                        >
                          <span
                            className="absolute left-0 bottom-full mb-0.5 whitespace-nowrap rounded px-1 text-[0.65rem] font-medium text-white"
                            style={{ backgroundColor: color.replace("rgb(", "rgba(").replace(")", ", 0.85)") }}
                          >
                            {label}
                          </span>
                        </button>
                      );
                    })}
                  {reolinkImages.state === "ok" && !early.reolink && (
                    <span className="absolute bottom-1 right-1 rounded bg-black/60 px-1.5 py-0.5 text-[0.7rem] text-white/80">
                      {reolinkFrame.ts}
                    </span>
                  )}
                  {reolinkDraft && (
                    <div
                      className="pointer-events-none absolute border-2 border-dashed border-white"
                      style={{
                        left: `${reolinkDraft.x}%`,
                        top: `${reolinkDraft.y}%`,
                        width: `${reolinkDraft.w}%`,
                        height: `${reolinkDraft.h}%`,
                      }}
                    />
                  )}
                </>
              ) : (
                <div className="flex h-full items-center justify-center text-white/40 text-sm">
                  Pas de capture Reolink pour cet événement
                </div>
              )}
            </div>
            <div className="px-2 pb-1 pt-1 text-center text-[0.65rem] text-white/50">Chatière ext (Reolink)</div>
            {data.reolink_frames.length > 1 && (
              <div className="px-2 pb-2">
                <input
                  type="range"
                  min={0}
                  max={data.reolink_frames.length - 1}
                  value={reolinkIndex}
                  onChange={(e) => showImage("reolink", Number(e.target.value))}
                  className="w-full accent-white"
                />
                <div className="relative mt-1.5 h-[14px]">
                  {reolinkMarkerSegments.map((seg, i) => {
                    const n = data.reolink_frames.length;
                    const pct = (idx: number) => (idx / Math.max(1, n - 1)) * 100;
                    const left = pct(seg.start);
                    const width = Math.max(0, pct(seg.end) - left);
                    const single = seg.start === seg.end;
                    return (
                      <div
                        key={i}
                        className="absolute h-[6px] rounded-full"
                        style={{
                          left: `${left.toFixed(4)}%`,
                          width: single ? "10px" : `${width.toFixed(4)}%`,
                          transform: single ? "translateX(-50%)" : undefined,
                          top: seg.lane === "prey" ? 0 : "8px",
                          backgroundColor: SEG_COLOR[seg.kind],
                        }}
                      />
                    );
                  })}
                </div>
              </div>
            )}
            <div className="flex items-center justify-center gap-1 border-t border-white/10 p-2">
              <button
                onClick={() => step("reolink", -1)}
                disabled={data.reolink_frames.length <= 1}
                className="rounded-md bg-white/10 px-3 py-2 disabled:opacity-30"
              >
                ⏮
              </button>
              <button
                onClick={togglePlay}
                disabled={data.reolink_frames.length <= 1}
                className="rounded-md bg-white/10 px-3 py-2 disabled:opacity-30"
              >
                {playing ? "⏸" : "▶️"}
              </button>
              <button
                onClick={() => step("reolink", 1)}
                disabled={data.reolink_frames.length <= 1}
                className="rounded-md bg-white/10 px-3 py-2 disabled:opacity-30"
              >
                ⏭
              </button>
              <button
                onClick={() => setReolinkOverlayOn((o) => !o)}
                className={`rounded-md px-3 py-2 ${reolinkOverlayOn ? "bg-white/30" : "bg-white/10"}`}
                title="Afficher/masquer les détections"
              >
                🏷️
              </button>
              <button
                onClick={() => {
                  if (early.reolink) showImage("reolink", 0);
                  setReolinkDrawing((d) => !d);
                  setReolinkDraft(null);
                  setActiveReolinkObject(null);
                  setPlaying(false);
                }}
                disabled={!reolinkFrame}
                className={`rounded-md px-3 py-2 text-sm disabled:opacity-30 ${reolinkDrawing ? "bg-white/30" : "bg-white/10"}`}
                title="Ajouter une détection manquée"
              >
                {reolinkDrawing ? "✕ Dessin" : "✏️"}
              </button>
              <button
                onClick={() => {
                  setBulkTarget("reolink");
                  setActiveReolinkObject(null);
                  setReolinkDrawing(false);
                }}
                disabled={!data || data.reolink_frames.length === 0}
                className={`rounded-md px-3 py-2 text-sm disabled:opacity-30 ${bulkTarget === "reolink" ? "bg-white/30" : "bg-white/10"}`}
                title="Corriger tout le bloc (Reolink)"
              >
                📦
              </button>
              <button
                onClick={sendReolinkToPawsReview}
                disabled={!reolinkFrame || busy}
                className="rounded-md bg-white/10 px-3 py-2 text-sm disabled:opacity-30"
                title="Envoyer cette frame, déjà corrigée, vers Paws Review (validée)"
              >
                📤
              </button>
            </div>
          </div>
        )}
        </div>

        {/* Correction popover */}
        {activeObject && data && (
          <div className="border-t border-white/10 bg-neutral-900 p-3">
            <div className="mb-2 text-sm">
              {activeObject.name} ({activeObject.prob}%)
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                onClick={() => correct(activeObject, "confirm")}
                className="rounded-md bg-green-500/20 px-3 py-1.5 text-sm text-green-200"
              >
                ✓ Correct
              </button>
              {data.correction_labels
                .filter((l) => l !== activeObject.name)
                .map((label) => (
                  <button
                    key={label}
                    onClick={() => correct(activeObject, "correct", label)}
                    className="rounded-md bg-white/10 px-3 py-1.5 text-sm"
                  >
                    → {label}
                  </button>
                ))}
              <button
                onClick={() => correct(activeObject, "false_positive")}
                className="rounded-md bg-red-500/15 px-3 py-1.5 text-sm text-red-300"
              >
                Fausse détection
              </button>
              <button
                onClick={() => setActiveObject(null)}
                className="ml-auto rounded-md px-3 py-1.5 text-sm text-white/60"
              >
                Fermer
              </button>
            </div>
          </div>
        )}

        {/* 11.10 (round 2), Sid ("une correction globale en plus par
            bloc tant pour reolink que pour pi"): same action set as the
            single-object popover above, applied to every cat-identity
            detection across the whole bulkTarget panel at once. */}
        {bulkTarget && data && (
          <div className="border-t border-white/10 bg-neutral-900 p-3">
            <div className="mb-2 text-sm">
              Corriger tout le bloc ({bulkTarget === "pi" ? "caméra Pi" : "Reolink"}) :
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                onClick={() => correctBulk("confirm")}
                disabled={bulkBusy}
                className="rounded-md bg-green-500/20 px-3 py-1.5 text-sm text-green-200 disabled:opacity-40"
              >
                ✓ Confirmer tout
              </button>
              {data.correction_labels.map((label) => (
                <button
                  key={label}
                  onClick={() => correctBulk("correct", label)}
                  disabled={bulkBusy}
                  className="rounded-md bg-white/10 px-3 py-1.5 text-sm disabled:opacity-40"
                >
                  → {label}
                </button>
              ))}
              <button
                onClick={() => correctBulk("false_positive")}
                disabled={bulkBusy}
                className="rounded-md bg-red-500/15 px-3 py-1.5 text-sm text-red-300 disabled:opacity-40"
              >
                Fausse détection
              </button>
              <button
                onClick={() => setBulkTarget(null)}
                disabled={bulkBusy}
                className="ml-auto rounded-md px-3 py-1.5 text-sm text-white/60 disabled:opacity-40"
              >
                Fermer
              </button>
            </div>
          </div>
        )}

        {drawing && draft && draft.w >= 1 && draft.h >= 1 && data && (
          <div className="border-t border-white/10 bg-neutral-900 p-3">
            <div className="mb-2 text-sm">Nouvelle détection :</div>
            <div className="flex flex-wrap gap-2">
              {data.correction_labels.map((label) => (
                <button
                  key={label}
                  onClick={() => saveDraft(label)}
                  disabled={busy}
                  className="rounded-md bg-white/10 px-3 py-1.5 text-sm disabled:opacity-40"
                >
                  {label}
                </button>
              ))}
              <button
                onClick={() => {
                  setDraft(null);
                  setDrawing(false);
                }}
                className="ml-auto rounded-md px-3 py-1.5 text-sm text-white/60"
              >
                Annuler
              </button>
            </div>
          </div>
        )}

        {/* 10.10, Sid ("outils de correction... pour reolink"): same two
            popovers as above, scoped to the reolink panel's own state. */}
        {activeReolinkObject && data && (
          <div className="border-t border-white/10 bg-neutral-900 p-3">
            <div className="mb-2 text-sm">
              {activeReolinkObject.name} ({activeReolinkObject.prob}%)
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                onClick={() => correctReolink(activeReolinkObject, "confirm")}
                className="rounded-md bg-green-500/20 px-3 py-1.5 text-sm text-green-200"
              >
                ✓ Correct
              </button>
              {data.correction_labels
                .filter((l) => l !== activeReolinkObject.name)
                .map((label) => (
                  <button
                    key={label}
                    onClick={() => correctReolink(activeReolinkObject, "correct", label)}
                    className="rounded-md bg-white/10 px-3 py-1.5 text-sm"
                  >
                    → {label}
                  </button>
                ))}
              <button
                onClick={() => correctReolink(activeReolinkObject, "false_positive")}
                className="rounded-md bg-red-500/15 px-3 py-1.5 text-sm text-red-300"
              >
                Fausse détection
              </button>
              <button
                onClick={() => setActiveReolinkObject(null)}
                className="ml-auto rounded-md px-3 py-1.5 text-sm text-white/60"
              >
                Fermer
              </button>
            </div>
          </div>
        )}

        {reolinkDrawing && reolinkDraft && reolinkDraft.w >= 1 && reolinkDraft.h >= 1 && data && (
          <div className="border-t border-white/10 bg-neutral-900 p-3">
            <div className="mb-2 text-sm">Nouvelle détection (Reolink) :</div>
            <div className="flex flex-wrap gap-2">
              {data.correction_labels.map((label) => (
                <button
                  key={label}
                  onClick={() => saveReolinkDraft(label)}
                  disabled={busy}
                  className="rounded-md bg-white/10 px-3 py-1.5 text-sm disabled:opacity-40"
                >
                  {label}
                </button>
              ))}
              <button
                onClick={() => {
                  setReolinkDraft(null);
                  setReolinkDrawing(false);
                }}
                className="ml-auto rounded-md px-3 py-1.5 text-sm text-white/60"
              >
                Annuler
              </button>
            </div>
          </div>
        )}

        {message && <p className="px-3 text-center text-xs text-white/60">{message}</p>}

        {/* Toolbar - global, per-event actions only now; per-camera
            play/scrub/overlay controls moved into each panel above (10.10,
            Sid: "deux lecteurs vidéos identiques côte à côte"). */}
        <div className="flex items-center justify-end gap-1 border-t border-white/10 p-2">
          <div className="flex gap-1">
            <a
              href={frame ? `/app-api/v1/events/${blockId}/download/${frame.pid}` : undefined}
              className="rounded-md bg-white/10 px-3 py-2"
              title="Télécharger cette photo"
            >
              💾
            </a>
            <a
              href={`/app-api/v1/events/${blockId}/download-zip`}
              className="rounded-md bg-white/10 px-3 py-2"
              title="Télécharger tout (ZIP)"
            >
              🗂️
            </a>
            <button onClick={doDelete} disabled={busy} className="rounded-md bg-red-500/15 px-3 py-2 text-red-300 disabled:opacity-30" title="Supprimer l'événement">
              🗑️
            </button>
            <button onClick={onClose} className="rounded-md bg-white/10 px-3 py-2" title="Fermer">
              ✕
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
