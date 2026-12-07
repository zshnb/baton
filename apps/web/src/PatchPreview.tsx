import { useEffect, useState } from "react";
import { File, PatchDiff, WorkerPoolContext, type SupportedLanguages } from "@pierre/diffs/react";
import { getOrCreateWorkerPoolSingleton } from "@pierre/diffs/worker";
import { currentTheme } from "./theme.ts";

const poolOptions = {
  poolSize: 1,
  mainThreadMaxCharacters: 10_000,
  workerFactory: () => new Worker(new URL("./diff.worker.ts", import.meta.url), { type: "module" }),
};

function useDiffWorker() {
  const [worker] = useState(() => getOrCreateWorkerPoolSingleton({ poolOptions, highlighterOptions: {} }));
  return worker;
}

function useCodeTheme() {
  const [theme, setTheme] = useState(currentTheme);
  useEffect(() => {
    const observer = new MutationObserver(() => setTheme(currentTheme()));
    observer.observe(document.querySelector('meta[name="color-scheme"]')!, { attributes: true });
    return () => observer.disconnect();
  }, []);
  return theme;
}

export function CodePreview({ source, language }: { source: string; language: string }) {
  const worker = useDiffWorker();
  const theme = useCodeTheme();
  return <WorkerPoolContext.Provider value={worker}>
    <File file={{ name: "snippet", contents: source, lang: language as SupportedLanguages }}
      options={{ disableFileHeader: true, disableLineNumbers: true, themeType: theme, overflow: "scroll" }} />
  </WorkerPoolContext.Provider>;
}

export default function PatchPreview({ patch, style }: { patch: string; style: "unified" | "split" }) {
  const worker = useDiffWorker();
  const theme = useCodeTheme();
  return <WorkerPoolContext.Provider value={worker}>
    <PatchDiff patch={patch} options={{ diffStyle: style, themeType: theme, disableFileHeader: true, overflow: "scroll" }} />
  </WorkerPoolContext.Provider>;
}
