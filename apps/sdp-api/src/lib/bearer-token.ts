/** Only the scheme is case-insensitive. Pass the credential through unchanged. */
export function extractBearerToken(authorization: string | undefined): string | null {
  if (!authorization || !/^Bearer /i.test(authorization)) {
    return null;
  }
  return authorization.slice("Bearer ".length);
}

/** A routing hint only. The session still needs to be verified. */
export function looksLikeJwt(token: string): boolean {
  return token.split(".").length === 3;
}
