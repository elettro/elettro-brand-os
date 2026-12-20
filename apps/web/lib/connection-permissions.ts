// Server-side exception for one account. Brand membership and publishing permissions
// outside Connections are checked independently.
export function connectionsReadOnly(email: string, brand: string): boolean {
  return email.trim().toLowerCase() === "amee@silverbackmusic.net" &&
    brand.trim().toLowerCase() === "stashbox";
}
