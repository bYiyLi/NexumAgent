import { useEffect } from "react";
import { Window } from "@wailsio/runtime";
import { FoundationService } from "../bindings/github.com/bYiyLi/NexumAgent/desktop";

// Only observe after the startup gate and after the viewport settles. Wails
// owns the monitor/rasterization scale; never use these readings to scale CSS.
export function useDisplayMetrics(ready: boolean) {
  useEffect(() => {
    if (!ready) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let generation = 0;
    let resolution: MediaQueryList | undefined;
    const schedule = () => {
      const revision = ++generation;
      clearTimeout(timer);
      if (document.visibilityState !== "visible") return;
      timer = setTimeout(() => {
        if (!active || revision !== generation || document.visibilityState !== "visible") return;
        void (async () => {
          try {
            // Read only from a live visible renderer. Do not touch the
            // WebView2 controller on native minimise/restore events.
            if (await Window.IsMinimised() || !active || revision !== generation || document.visibilityState !== "visible") return;
            const [size, screen, zoom] = await Promise.all([Window.Size(), Window.GetScreen(), Window.GetZoom()]);
            if (!active || revision !== generation || document.visibilityState !== "visible" || !screen) return;
            await FoundationService.RecordDisplayMetrics({
              windowWidth: size.width, windowHeight: size.height,
              workWidth: screen.WorkArea.Width, workHeight: screen.WorkArea.Height,
              viewportWidth: window.innerWidth, viewportHeight: window.innerHeight,
              devicePixelRatio: window.devicePixelRatio, monitorScale: screen.ScaleFactor,
              pageZoom: zoom, bodyFontSize: Number.parseFloat(getComputedStyle(document.body).fontSize),
            });
          } catch { /* Diagnostics cannot block application startup or navigation. */ }
        })();
      }, 1100);
    };
    const watchResolution = () => {
      resolution?.removeEventListener("change", watchResolution);
      resolution = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
      resolution.addEventListener("change", watchResolution);
      schedule();
    };
    window.addEventListener("resize", schedule);
    document.addEventListener("visibilitychange", schedule);
    watchResolution();
    return () => {
      active = false; clearTimeout(timer);
      resolution?.removeEventListener("change", watchResolution);
      window.removeEventListener("resize", schedule);
      document.removeEventListener("visibilitychange", schedule);
    };
  }, [ready]);
}
