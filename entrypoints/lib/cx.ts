export function cx(
  stylexResult: { readonly className?: string },
  ...extras: ReadonlyArray<string | false | undefined>
): string {
  return [stylexResult.className, ...extras].filter(Boolean).join(" ");
}
