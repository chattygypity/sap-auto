export function readAccountRoute(address) {
  const url = new URL(address);
  const fragment = new URLSearchParams(url.hash.slice(1));
  const type = fragment.get("type") || url.searchParams.get("type");
  const mode = url.searchParams.get("auth");
  const fromEmail = type === "invite" || type === "recovery";
  if (mode === "finish" || fromEmail) {
    const tokenHash = url.searchParams.get("token_hash");
    const accessToken = fragment.get("access_token");
    const refreshToken = fragment.get("refresh_token");
    const authorize = tokenHash ? { token_hash: tokenHash, type }
      : accessToken && refreshToken ? { access_token: accessToken, refresh_token: refreshToken } : null;
    const error = fragment.has("error") || fragment.has("error_code")
      || url.searchParams.has("error") || url.searchParams.has("error_code");
    return { mode: "finish", authorize: fromEmail && !error ? authorize : null };
  }
  return { mode: mode === "forgot" || mode === "change" ? mode : null };
}
