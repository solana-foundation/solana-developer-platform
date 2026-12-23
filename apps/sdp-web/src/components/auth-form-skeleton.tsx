import { SkeletonBlock } from "@sdp/ui/skeleton-block";

const FORM_PLACEHOLDERS = {
  "sign-in": { titleLines: ["w-56", "w-64"], fields: ["email"] },
  "sign-up": { titleLines: ["w-52"], fields: ["email", "password"] },
} as const satisfies Record<string, { titleLines: readonly string[]; fields: readonly string[] }>;

export function AuthFormSkeleton({ form }: { form: keyof typeof FORM_PLACEHOLDERS }) {
  const { titleLines, fields } = FORM_PLACEHOLDERS[form];
  return (
    <div aria-hidden="true" className="flex w-full flex-col gap-8">
      <div>
        {titleLines.map((width) => (
          <div key={width} className="flex h-8 items-center">
            <SkeletonBlock className={`h-6 ${width}`} />
          </div>
        ))}
      </div>
      <div className="flex flex-col gap-6">
        <div className="grid grid-cols-3 gap-2">
          <SkeletonBlock className="h-10 rounded-control" />
          <SkeletonBlock className="h-10 rounded-control" />
          <SkeletonBlock className="h-10 rounded-control" />
        </div>
        <div className="flex h-4 items-center">
          <div className="h-px w-full bg-border-default" />
        </div>
        {fields.map((field) => (
          <div key={field} className="flex flex-col gap-2">
            <SkeletonBlock className="h-4 w-24" />
            <div className="h-9 border-b border-border-default" />
          </div>
        ))}
      </div>
      <SkeletonBlock className="h-10 rounded-control" />
    </div>
  );
}
