import { useEffect, useState } from "react";
import { PatchDiff, WorkerPoolContextProvider } from "@pierre/diffs/react";
import { currentTheme } from "./theme.ts";

const poolOptions = {
  poolSize: 1,
  mainThreadMaxCharacters: 10_000,
  workerFactory: () => new Worker(new URL("./diff.worker.ts", import.meta.url), { type: "module" }),
};

export default function PatchPreview({ patch, style }: { patch: string; style: "unified" | "split" }) {
  const [theme, setTheme] = useState(currentTheme);
  useEffect(() => {
    const observer = new MutationObserver(() => setTheme(currentTheme()));
    observer.observe(document.querySelector('meta[name="color-scheme"]')!, { attributes: true });
    return () => observer.disconnect();
  }, []);
  return <WorkerPoolContextProvider poolOptions={poolOptions} highlighterOptions={{}}>
    <PatchDiff patch={patch} options={{ diffStyle: style, themeType: theme, disableFileHeader: true, overflow: "scroll" }} />
  </WorkerPoolContextProvider>;
}
