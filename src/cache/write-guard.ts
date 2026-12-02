// Race-free cache-write guard: prevents a cold read that started before a
// moderation takedown from populating memory or disk cache after denial.

let globalDenyCheck: ((id: string) => boolean | Promise<boolean>) | null = null;

export class ContentDeniedError extends Error {
  constructor(readonly id: string) {
    super(`content denied: ${id}`);
  }
}

export function setCacheWriteDenyCheck(
  fn: ((id: string) => boolean | Promise<boolean>) | null,
): ((id: string) => boolean | Promise<boolean>) | null {
  const prev = globalDenyCheck;
  globalDenyCheck = fn;
  return prev;
}

export async function writeUnlessDenied(
  id: string,
  commit: () => void | Promise<void>,
): Promise<boolean> {
  if (globalDenyCheck && (await globalDenyCheck(id))) return false;
  await commit();
  return true;
}

export function contentDeniedResponse(id: string): Response {
  return new Response(
    JSON.stringify({ error: "Unavailable For Legal Reasons", id }),
    {
      status: 451,
      headers: {
        "Content-Type": "application/json; charset=UTF-8",
        "Cache-Control": "no-store",
      },
    },
  );
}
