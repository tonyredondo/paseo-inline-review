import { useReviewTranslation } from "./translations";
import { copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";

/** Ignore a clipboard promise that finishes after navigation or a newer copy. */
export function useCopy(text: string, duration = 1_600) {
  const t = useReviewTranslation();
  const toast = useToast();
  const [copied, setCopied] = useState(false);
  const version = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    setCopied(false);
    return () => {
      version.current++;
      if (timer.current) clearTimeout(timer.current);
    };
  }, [text]);
  async function copy() {
    const current = ++version.current;
    try {
      await copyText(text);
      if (current !== version.current) return;
      if (timer.current) clearTimeout(timer.current);
      setCopied(true);
      timer.current = setTimeout(() => setCopied(false), duration);
    } catch {
      if (current === version.current) toast.error(t("copyFailed"));
    }
  }
  return { copied, copy };
}
