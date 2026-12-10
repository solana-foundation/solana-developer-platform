"use client";

import { useCallback, useEffect, useRef, useState } from "react";

export interface UseCopyReturn {
  copied: boolean;
  value?: string;
  copy: (value: string) => Promise<void>;
}

export function useCopy(delay = 1000): UseCopyReturn {
  const [value, setValue] = useState<string | undefined>();
  const [copied, setCopied] = useState(false);
  // The reset timer is tracked so a second copy supersedes the first one's reset
  // (a stale timer would end the fresh "Copied" state early) and so an unmounted
  // instance never sets state from a timer that outlived it.
  const resetRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    return () => clearTimeout(resetRef.current);
  }, []);

  const copyToClipboard = useCallback(
    async (text: string) => {
      await navigator.clipboard.writeText(text);
      setValue(text);
      setCopied(true);
      clearTimeout(resetRef.current);
      resetRef.current = setTimeout(() => setCopied(false), delay);
    },
    [delay]
  );

  return { value, copied, copy: copyToClipboard };
}
