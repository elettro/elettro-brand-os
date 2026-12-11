// No server-side sign-in redirect here: a redirect would drop the link's #token part when the
// sign-in form is shown. The page checks sign-in itself, keeps the token across sign-in, and is
// owner only. Each upload call is authorized by the signed, 30-minute link token, not the session.
export default function Layout({ children }: Readonly<{ children: React.ReactNode }>) {
  return children;
}
