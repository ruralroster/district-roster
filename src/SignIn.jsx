import { useState } from 'react';
import { supabase, appUrl, ARRIVED_WITH_DEAD_LINK, DEAD_LINK_MESSAGE } from './supabase';

export default function SignIn() {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState(ARRIVED_WITH_DEAD_LINK ? DEAD_LINK_MESSAGE : '');
  const [busy, setBusy] = useState(false);

  async function signIn(e) {
    e.preventDefault();
    setBusy(true);
    setError('');
    const { error } = await supabase.auth.signInWithPassword({ email: email.trim(), password });
    if (error) setError(error.message);
    setBusy(false);
  }

  async function resetPassword() {
    if (!email.trim()) {
      setError('Enter your email first.');
      return;
    }
    setBusy(true);
    setError('');
    const { error } = await supabase.auth.resetPasswordForEmail(email.trim(), { redirectTo: appUrl });
    if (error) setError(error.message);
    else setMessage('Check your email for a link to set a new password.');
    setBusy(false);
  }

  return (
    <div className="page narrow signin">
      <div className="signin-brand">
        <img src={`${import.meta.env.BASE_URL}icons/icon-192.png`} alt="" className="brand-mark large" />
        <h1>DR App</h1>
        <p className="muted">District shifts for rural doctors</p>
      </div>
      <form className="card stack" onSubmit={signIn}>
        <label>
          Email
          <input type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
        </label>
        <label>
          Password
          <input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
        </label>
        {error && <p className="error">{error}</p>}
        {message && <p className="ok">{message}</p>}
        <button type="submit" disabled={busy}>Sign in</button>
        <button type="button" className="link" onClick={resetPassword} disabled={busy}>Forgot password?</button>
      </form>
      <p className="muted small">
        Already on Rstar at your site? You don't need a new password: sign in here with the same email and
        password you use for Rstar.
      </p>
    </div>
  );
}
