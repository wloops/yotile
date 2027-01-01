import { useEffect, useState } from "react";
import { cleanupCountdown } from "./diskSafetyPresentation";

export function CleanupCountdown({ expiresAt }: { expiresAt: string | null }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (expiresAt === null) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [expiresAt]);
  return (
    <time dateTime={expiresAt ?? undefined} className="tabular-nums">
      {cleanupCountdown(expiresAt, now)}
    </time>
  );
}
