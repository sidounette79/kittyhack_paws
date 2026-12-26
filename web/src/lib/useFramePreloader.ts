import { useCallback, useEffect, useRef, useState } from "react";

// 26.12, Sid ("au début, je vois bien l'image, globalement le carré
// d'identification mais l'élément identifié ne se voit pas"): the player
// moved on with the clock whether or not the frame's image had arrived -
// the box and time of the new frame were drawn over a picture still
// loading. Loads the frames ahead of the current one and tells the player
// which ones can really be shown.
const PARALLEL = 4;
const AHEAD = 60;

export function useFramePreloader(urls: string[], index: number) {
  // Keeping the Image objects alive is what makes a later <img src> with
  // the same URL paint at once.
  const loaded = useRef(new Map<string, { img: HTMLImageElement; state: "loading" | "ok" | "error" }>());
  const urlsRef = useRef(urls);
  const indexRef = useRef(index);
  urlsRef.current = urls;
  indexRef.current = index;
  const [, repaint] = useState(0);

  const pump = useCallback(() => {
    let loading = 0;
    loaded.current.forEach((e) => {
      if (e.state === "loading") loading++;
    });
    const from = indexRef.current;
    const until = Math.min(urlsRef.current.length, from + AHEAD);
    for (let i = from; i < until; i++) {
      const url = urlsRef.current[i];
      if (loaded.current.has(url)) continue;
      // The frame on screen never waits for its turn behind the others.
      if (loading >= PARALLEL && i !== from) return;
      const entry = { img: new Image(), state: "loading" as "loading" | "ok" | "error" };
      loaded.current.set(url, entry);
      loading++;
      const settle = (state: "ok" | "error") => () => {
        entry.state = state;
        if (urlsRef.current[indexRef.current] === url) repaint((n) => n + 1);
        pump();
      };
      entry.img.onload = settle("ok");
      entry.img.onerror = settle("error");
      entry.img.src = url;
    }
  }, []);

  useEffect(pump, [pump, urls, index]);

  useEffect(() => {
    const entries = loaded.current;
    return () => {
      entries.forEach((e) => {
        e.img.onload = e.img.onerror = null;
        if (e.state === "loading") e.img.src = "";
      });
      entries.clear();
    };
  }, []);

  // A failed image counts as settled, so that one missing file never
  // stops the playback.
  const isSettled = useCallback((i: number) => {
    const e = loaded.current.get(urlsRef.current[i]);
    return e !== undefined && e.state !== "loading";
  }, []);

  return { state: loaded.current.get(urls[index])?.state ?? "loading", isSettled };
}
