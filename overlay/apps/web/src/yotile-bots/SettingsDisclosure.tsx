import type { ReactNode } from "react";
import { ChevronRight } from "lucide-react";

export function SettingsDisclosure({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: ReactNode;
}) {
  return (
    <details className="group/disclosure border-t border-border/60">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-4 rounded-md py-4 text-sm hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
        <span className="min-w-0">
          <span className="block font-medium">{title}</span>
          {description && (
            <span className="mt-1 block text-xs text-muted-foreground">{description}</span>
          )}
        </span>
        <ChevronRight
          aria-hidden
          className="size-4 shrink-0 text-muted-foreground group-open/disclosure:rotate-90"
        />
      </summary>
      <div className="space-y-3 pb-5">{children}</div>
    </details>
  );
}
