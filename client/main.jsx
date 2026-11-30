import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';

async function api(url, options = {}) {
  const isFile = options.body instanceof FormData;
  const response = await fetch(`/api${url}`, { ...options, credentials: 'same-origin',
    headers: { 'X-Stake-Request': '1', ...(!isFile && options.body ? { 'Content-Type': 'application/json' } : {}) },
    body: options.body ? (isFile ? options.body : JSON.stringify(options.body)) : undefined });
  if (response.status === 204) return null;
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error || 'Unable to complete this request.'), { status: response.status });
  return result;
}

// The browser's IANA zone; deadlines are wall-clock times in the zone saved with each goal.
const browserTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
function formatDeadline(time) {
  const [hours, minutes] = String(time).split(':').map(Number);
  return `${hours % 12 || 12}:${String(minutes).padStart(2, '0')} ${hours < 12 ? 'AM' : 'PM'}`;
}
function describeSchedule(goal) {
  if (!goal.frequency) return 'No schedule set';
  const by = `by ${formatDeadline(goal.deadline_time)}`;
  return goal.frequency === 'daily' ? `Every day ${by}` : `${goal.times_per_week} ${goal.times_per_week === 1 ? 'time' : 'times'} per week ${by}`;
}

function Brand() { return <a className="brand" href="/" aria-label="Stake home">stake.</a>; }

function App() {
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);
  const [bootError, setBootError] = useState('');
  useEffect(() => {
    api('/auth/me').then(({ user }) => setUser(user)).catch(error => {
      if (error.status !== 401) setBootError('We could not connect to Stake. Check that the server and database are running, then reload.');
    }).finally(() => setLoading(false));
  }, []);
  if (loading) return <main className="loading"><Brand /><p>Getting things ready…</p></main>;
  if (bootError) return <main className="loading"><Brand /><p role="alert">{bootError}</p><button onClick={() => location.reload()}>Try again</button></main>;
  return user ? <Dashboard user={user} setUser={setUser} /> : <Auth onAuth={setUser} />;
}

function Auth({ onAuth }) {
  const [register, setRegister] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit(event) {
    event.preventDefault(); setError(''); setBusy(true);
    const data = Object.fromEntries(new FormData(event.currentTarget));
    try { const result = await api(`/auth/${register ? 'register' : 'login'}`, { method: 'POST', body: data }); onAuth(result.user); }
    catch (error) { setError(error.message); }
    finally { setBusy(false); }
  }
  return <main className="auth-layout">
    <header className="auth-header"><Brand /><p>Goals and accountability</p></header>
    <section className="auth-panel"><div className="auth-form"><h1>{register ? 'Create an account' : 'Log in'}</h1><p className="muted">{register ? 'Save your goals and manage your stake photos.' : 'Log in to view your goals.'}</p>
      <div className="auth-tabs"><button aria-pressed={register} onClick={() => { setRegister(true); setError(''); }} disabled={busy}>Create account</button><button aria-pressed={!register} onClick={() => { setRegister(false); setError(''); }} disabled={busy}>Log in</button></div>
      <form onSubmit={submit} key={String(register)}>
        {register && <label>Your name<input name="name" autoComplete="name" placeholder="Your name" maxLength={80} required /></label>}
        <label>Email address<input name="email" type="email" autoComplete="email" placeholder="you@example.com" maxLength={254} required /></label>
        <label>Password<input name="password" type="password" autoComplete={register ? 'new-password' : 'current-password'} placeholder={register ? 'At least 12 characters' : 'Your password'} minLength={register ? 12 : undefined} required /></label>
        {register && <p className="field-help">Use at least 12 characters</p>}
        {error && <p className="error" role="alert">{error}</p>}
        <button className="primary wide" disabled={busy}>{busy ? 'One moment…' : register ? 'Create account' : 'Log in'}</button>
      </form><p className="privacy-note">Stake photos are private to your account.</p>
    </div></section>
  </main>;
}

function Dashboard({ user, setUser }) {
  const [goals, setGoals] = useState([]);
  const [view, setView] = useState('goals');
  const [creating, setCreating] = useState(false);
  const [frequency, setFrequency] = useState('daily');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [users, setUsers] = useState([]);
  async function reload() {
    try { const result = await api('/goals'); setGoals(result.goals); setError(''); }
    catch (e) { if (e.status === 401) setUser(null); else setError(e.message); }
    finally { setLoading(false); }
  }
  useEffect(() => { reload(); }, []);
  async function createGoal(event) {
    event.preventDefault(); setBusy(true); setError('');
    const { timesPerWeek, ...body } = Object.fromEntries(new FormData(event.currentTarget));
    body.targetDate ||= null;
    body.timezone = browserTimeZone;
    if (body.frequency === 'weekly') body.timesPerWeek = Number(timesPerWeek);
    try { await api('/goals', { method: 'POST', body }); setCreating(false); setFrequency('daily'); setNotice('Goal saved.'); await reload(); }
    catch (e) { setError(e.message); }
    finally { setBusy(false); }
  }
  async function logout() {
    setBusy(true);
    try { await api('/auth/logout', { method: 'POST' }); setUser(null); }
    catch (e) { setError(e.message); }
    finally { setBusy(false); }
  }
  async function showAdmin() {
    setError('');
    try { const result = await api('/admin/users'); setUsers(result.users); setView('admin'); }
    catch (e) { setError(e.message); }
  }
  return <div className="app-shell">
    <aside className="sidebar"><Brand /><nav><button className={view === 'goals' ? 'selected' : ''} onClick={() => setView('goals')}>My goals</button><button className={view === 'feed' ? 'selected' : ''} onClick={() => setView('feed')}>Feed</button><button className={view === 'friends' ? 'selected' : ''} onClick={() => setView('friends')}>Friends</button><button className={view === 'account' ? 'selected' : ''} onClick={() => setView('account')}>My account</button>{user.role === 'admin' && <button className={view === 'admin' ? 'selected' : ''} onClick={showAdmin}>Administration</button>}</nav><div className="sidebar-bottom"><div className="profile"><span className="avatar">{user.name.slice(0, 1).toUpperCase()}</span><div><strong>{user.name}</strong><small>{user.role === 'admin' ? 'Administrator' : 'Member'}</small></div></div><button className="logout" onClick={logout} disabled={busy}>Log out</button></div></aside>
    <main className="workspace">
      {error && <p role="alert" className="error">{error} <button className="text-button" onClick={reload}>Retry</button></p>}
      {view === 'goals' && <><div className="page-heading"><div><h1>My goals</h1><p className="muted">Create goals and add a private stake photo.</p></div><button className="primary" onClick={() => { setCreating(!creating); setNotice(''); }}>{creating ? 'Close form' : 'New goal'}</button></div>
        <section className="summary" aria-label="Goal summary"><div><strong>{goals.length}</strong><span>Goals</span></div><div><strong>{goals.filter(g => g.stake_photo_id).length}</strong><span>With a stake photo</span></div></section>
        {notice && <p className="success" role="status">{notice}</p>}
        {creating && <section className="new-goal"><h2>New goal</h2><form onSubmit={createGoal}><label>Goal title<input name="title" maxLength={120} placeholder="e.g. Study for 30 minutes each day" required autoFocus /></label><label>Description <span className="muted">(optional)</span><textarea name="description" maxLength={1000} placeholder="Add details about your goal" rows={3} /></label><label>Target date <span className="muted">(optional)</span><input name="targetDate" type="date" /></label><label>Frequency<select name="frequency" value={frequency} onChange={e => setFrequency(e.target.value)}><option value="daily">Every day</option><option value="weekly">Some days each week</option></select></label>{frequency === 'weekly' && <label>Times per week<input name="timesPerWeek" type="number" min={1} max={7} step={1} defaultValue={3} required /></label>}<label>Deadline time<input name="deadlineTime" type="time" defaultValue="21:00" required /></label><p className="field-help">Deadlines use your time zone, <strong>{browserTimeZone}</strong>. The deadline is a hard cutoff with no grace period.</p><div className="form-actions"><button type="button" className="secondary" onClick={() => setCreating(false)} disabled={busy}>Cancel</button><button className="primary" disabled={busy}>{busy ? 'Saving…' : 'Save goal'}</button></div></form></section>}
        <div className="section-title"><h2>Saved goals</h2></div>
        {loading ? <p role="status">Loading your goals…</p> : goals.length ? <div className="goal-grid">{goals.map(goal => <GoalCard key={goal.id} goal={goal} onChanged={reload} />)}</div> : <section className="empty"><h2>No goals yet</h2><p>Create a goal to get started.</p><button className="secondary" onClick={() => setCreating(true)}>Create your first goal</button></section>}
        <p className="build-note">Goals are saved as drafts and can be activated once they have a stake photo. Active goals take one photo check-in per day, which your friends see in their feed. Stake photos stay private unless you miss your deadline.</p></>}
      {view === 'feed' && <Feed onSignedOut={() => setUser(null)} onFindFriends={() => setView('friends')} />}
      {view === 'friends' && <Friends onSignedOut={() => setUser(null)} />}
      {view === 'account' && <><div className="page-heading"><div><h1>My account</h1></div></div><section className="account-card"><dl><dt>Name</dt><dd>{user.name}</dd><dt>Email</dt><dd>{user.email}</dd><dt>Account type</dt><dd>{user.role}</dd></dl><p className="muted">Your private stake photos are visible only to you.</p></section></>}
      {view === 'admin' && <AdminPanel users={users} />}
    </main>
  </div>;
}

const reportReasonLabels = {
  explicit_material: 'Explicit Material',
  self_harm: 'Self-harm',
  offensive: 'Offensive',
  not_contributing_to_goal: 'Not contributing to goal',
};

function AdminPanel({ users }) {
  const [reports, setReports] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busyId, setBusyId] = useState(null);

  async function loadReports() {
    setError('');
    try {
      const result = await api('/admin/photo-reports');
      setReports(result.reports);
    } catch (e) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { loadReports(); }, []);

  async function review(report, action) {
    if (action === 'remove' && !window.confirm('Remove this photo and its check-in, if it is one? This cannot be undone.')) return;
    setBusyId(report.id);
    setError('');
    setNotice('');
    try {
      await api(`/admin/photo-reports/${report.id}/review`, { method: 'POST', body: { action } });
      setNotice(action === 'verify' ? 'Photo verified and report closed.' : 'Photo removed and report closed.');
      await loadReports();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusyId(null);
    }
  }

  const statusLabel = status => status === 'open' ? 'Needs review' : status === 'dismissed' ? 'Verified / kept' : 'Denied / removed';

  return <>
    <div className="page-heading"><div><h1>Administration</h1><p className="muted">Review reported photos and flagged check-ins.</p></div></div>
    {error && <p className="error" role="alert">{error} <button className="text-button" onClick={loadReports}>Retry</button></p>}
    {notice && <p className="success" role="status">{notice}</p>}
    <section className="admin-section">
      <div className="section-title"><h2>Reported photos and check-ins</h2></div>
      {loading ? <p role="status">Loading reports…</p> : reports.length === 0
        ? <section className="empty"><h2>No reports yet</h2><p>New photo reports will appear here for review.</p></section>
        : <div className="admin-report-list">{reports.map(report => <article className="admin-report" key={report.id}>
          {report.photo_id
            ? <img className="admin-report-photo" src={`/api/photos/${report.photo_id}`} alt={`Reported ${report.photo_kind === 'checkin' ? 'check-in' : 'released stake'} for ${report.goal_title || 'a goal'}`} />
            : <div className="admin-report-removed">Photo removed</div>}
          <div className="admin-report-details">
            <h3>{report.goal_title || 'Goal no longer available'}</h3>
            <p>{report.photo_kind === 'checkin' ? 'Flagged check-in' : report.photo_kind === 'stake' ? 'Released stake' : 'Reported photo'}{report.checkin_date ? ` · ${report.checkin_date}` : ''}{report.stake_missed_date ? ` · missed ${report.stake_missed_date}` : ''}</p>
            <p>Photo owner: {report.owner_name || 'Unavailable'} · Reported by: {report.reporter_name}</p>
            <p>Reason: {reportReasonLabels[report.reason] || report.reason} · Reported {new Date(report.created_at).toLocaleString()}</p>
            <p className="admin-report-status">{statusLabel(report.status)}{report.reviewed_at ? ` · reviewed ${new Date(report.reviewed_at).toLocaleString()}` : ''}</p>
            {report.status === 'open' && <div className="admin-report-actions">
              <button className="secondary" onClick={() => review(report, 'verify')} disabled={busyId === report.id}>{busyId === report.id ? 'Saving…' : 'Verify / keep photo'}</button>
              <button className="danger" onClick={() => review(report, 'remove')} disabled={busyId === report.id}>{busyId === report.id ? 'Saving…' : 'Deny / remove photo'}</button>
            </div>}
          </div>
        </article>)}</div>}
    </section>
    <section className="admin-section">
      <div className="section-title"><h2>Member directory</h2><span className="muted">Newest 100 accounts</span></div>
      <div className="table-wrap"><table><thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Status</th></tr></thead><tbody>{users.map(u => <tr key={u.id}><td>{u.name}</td><td>{u.email}</td><td>{u.role}</td><td>{u.account_status}</td></tr>)}</tbody></table></div>
    </section>
  </>;
}

const relativeTimeFormat = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
function relativeTime(iso) {
  const seconds = (Date.parse(iso) - Date.now()) / 1000;
  for (const [unit, size] of [['day', 86400], ['hour', 3600], ['minute', 60]]) {
    if (Math.abs(seconds) >= size) return relativeTimeFormat.format(Math.round(seconds / size), unit);
  }
  return 'just now';
}

// A YYYY-MM-DD calendar date, shown as written: parsed as local midnight so no
// time zone conversion can move it to another day.
function calendarDate(value) {
  return new Date(`${value}T00:00:00`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
}

function FeedItem({ item }) {
  const release = item.kind === 'release';
  const at = release ? item.released_at : item.submitted_at;

  return <article className="feed-item"><div className="feed-meta"><strong>{item.friend.name}</strong><time dateTime={at} title={new Date(at).toLocaleString()}>{relativeTime(at)}</time></div>
    <p className="feed-goal">{release ? <>Missed {item.goal.title} on <time dateTime={item.stake_missed_date}>{calendarDate(item.stake_missed_date)}</time>, so their stake was released.</> : item.goal.title}</p>
    <img className="feed-photo" src={`/api/photos/${item.photo_id}`} alt={release ? `${item.friend.name}'s released stake for ${item.goal.title}` : `${item.friend.name}'s check-in for ${item.goal.title}`} loading="lazy" />
    <ReportPhoto photoId={item.photo_id} /></article>;
}

function Feed({ onSignedOut, onFindFriends }) {
  const [items, setItems] = useState([]);
  const [nextCursor, setNextCursor] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  async function load(cursor) {
    setLoading(true); setError('');
    try {
      const result = await api(`/feed${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`);
      setItems(current => cursor ? [...current, ...result.items] : result.items);
      setNextCursor(result.nextCursor);
    }
    catch (e) { if (e.status === 401) onSignedOut(); else setError(e.message); }
    finally { setLoading(false); }
  }
  useEffect(() => { load(); }, []);
  return <><div className="page-heading"><div><h1>Feed</h1><p className="muted">Check-ins from your friends, and their stake photos when they miss a day.</p></div></div>
    {error && <p role="alert" className="error">{error} <button className="text-button" onClick={() => load(items.length ? nextCursor : undefined)}>Retry</button></p>}
    {items.length ? <div className="feed">{items.map(item => <FeedItem key={`${item.kind}-${item.id}`} item={item} />)}</div>
      : loading ? <p role="status">Loading your feed…</p>
      : !error && <section className="empty"><h2>Nothing in your feed yet</h2><p>When your friends check in on their goals, their photos appear here. Find people on the Friends page to start seeing their progress.</p><button className="secondary" onClick={onFindFriends}>Find friends</button></section>}
    {nextCursor && <button className="secondary wide feed-more" onClick={() => load(nextCursor)} disabled={loading}>{loading ? 'Loading…' : 'Load more'}</button>}</>;
}

function Friends({ onSignedOut }) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState([]);
  const [searching, setSearching] = useState(false);
  const [requests, setRequests] = useState({ incoming: [], outgoing: [] });
  const [friends, setFriends] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  // The user id or request id whose action is in flight.
  const [busyId, setBusyId] = useState(null);
  // The search term the results should match, so a slow response for an older term is dropped.
  const currentTerm = useRef('');
  const term = query.trim();

  function handle(e) { if (e.status === 401) onSignedOut(); else setError(e.message); }

  async function loadLists() {
    try {
      const [requestResult, friendResult] = await Promise.all([api('/friends/requests'), api('/friends')]);
      setRequests(requestResult);
      setFriends(friendResult.friends);
    }
    catch (e) { handle(e); }
    finally { setLoading(false); }
  }

  async function search(q) {
    if (q.length < 2) return;
    setSearching(true);
    try {
      const result = await api(`/users/search?q=${encodeURIComponent(q)}`);
      if (currentTerm.current === q) setResults(result.users);
    }
    catch (e) { if (currentTerm.current === q) handle(e); }
    finally { if (currentTerm.current === q) setSearching(false); }
  }

  useEffect(() => { loadLists(); }, []);
  useEffect(() => {
    currentTerm.current = term;
    if (term.length < 2) { setResults([]); setSearching(false); return; }
    const timer = setTimeout(() => search(term), 300);
    return () => clearTimeout(timer);
  }, [term]);

  function retry() { setError(''); setLoading(true); return Promise.all([loadLists(), search(currentTerm.current)]); }

  async function act(id, request, message) {
    setBusyId(id); setError(''); setNotice('');
    try { await request(); setNotice(message); }
    catch (e) { handle(e); }
    // Refresh either way: a refused action usually means the relationship changed elsewhere.
    finally { await Promise.all([loadLists(), search(currentTerm.current)]); setBusyId(null); }
  }
  const sendRequest = member => act(member.id, () => api('/friends/requests', { method: 'POST', body: { addresseeId: member.id } }), `Friend request sent to ${member.name}.`);
  const respond = (request, action) => act(request.id, () => api(`/friends/requests/${request.id}/${action}`, { method: 'POST' }),
    action === 'accept' ? `You and ${request.user.name} are now friends.` : `Declined ${request.user.name}'s request.`);

  function resultControl(member) {
    if (member.relationship === 'none') return <button className="secondary" onClick={() => sendRequest(member)} disabled={busyId === member.id}>{busyId === member.id ? 'Sending…' : 'Add friend'}</button>;
    if (member.relationship === 'pending_outgoing') return <button className="secondary" disabled>Request sent</button>;
    if (member.relationship === 'friends') return <button className="secondary" disabled>Friends</button>;
    const incoming = requests.incoming.find(request => request.user.id === member.id);
    // The requests list can lag a search result by a moment; it catches up on the next refresh.
    return <button className="primary" onClick={() => respond(incoming, 'accept')} disabled={!incoming || busyId === incoming.id}>{incoming && busyId === incoming.id ? 'Saving…' : 'Accept'}</button>;
  }

  return <>
    <div className="page-heading"><div><h1>Friends</h1><p className="muted">Friends see your check-ins in their feed, and you see theirs.</p></div></div>
    {error && <p role="alert" className="error">{error} <button className="text-button" onClick={retry}>Retry</button></p>}
    {notice && <p className="success" role="status">{notice}</p>}

    <section className="friends-section">
      <div className="section-title"><h2>Find friends</h2></div>
      <label>Search by name<input type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder="Start typing a name" maxLength={254} autoComplete="off" /></label>
      {term.length < 2 ? <p className="field-help">Enter at least 2 characters to search.</p>
        : searching && !results.length ? <p role="status">Searching…</p>
        : results.length ? <ul className="member-list">{results.map(member => <li key={member.id}><strong>{member.name}</strong>{resultControl(member)}</li>)}</ul>
        : <p className="muted">No members match “{term}”.</p>}
    </section>

    <section className="friends-section">
      <div className="section-title"><h2>Requests</h2></div>
      {loading ? <p role="status">Loading requests…</p>
        : !requests.incoming.length && !requests.outgoing.length ? <section className="empty"><h2>No pending requests</h2><p>Friend requests you send or receive appear here.</p></section>
        : <ul className="member-list">
          {requests.incoming.map(request => <li key={request.id}><strong>{request.user.name}</strong><div className="member-actions">
            <button className="primary" onClick={() => respond(request, 'accept')} disabled={busyId === request.id}>{busyId === request.id ? 'Saving…' : 'Accept'}</button>
            <button className="secondary" onClick={() => respond(request, 'decline')} disabled={busyId === request.id}>{busyId === request.id ? 'Saving…' : 'Decline'}</button></div></li>)}
          {requests.outgoing.map(request => <li key={request.id}><strong>{request.user.name}</strong><span className="muted">Pending</span></li>)}
        </ul>}
    </section>

    <section className="friends-section">
      <div className="section-title"><h2>My friends</h2></div>
      {loading ? <p role="status">Loading friends…</p>
        : friends.length ? <ul className="member-list">{friends.map(friend => <li key={friend.id}><strong>{friend.name}</strong></li>)}</ul>
        : <section className="empty"><h2>No friends yet</h2><p>Search for people by name above and send them a friend request.</p></section>}
    </section>
  </>;
}

function GoalCard({ goal, onChanged }) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState(false);
  async function upload(event) {
    event.preventDefault(); setBusy(true); setError('');
    try { await api(`/goals/${goal.id}/stake`, { method: 'POST', body: new FormData(event.currentTarget) }); await onChanged(); }
    catch (e) { setError(e.message); }
    finally { setBusy(false); }
  }
  async function activate() {
    setBusy(true); setError('');
    try { await api(`/goals/${goal.id}/activate`, { method: 'POST' }); await onChanged(); }
    catch (e) { setError(e.message); }
    finally { setBusy(false); }
  }
  const active = goal.status === 'active';
  return <article className="goal-card"><div className="card-top"><span className={active ? 'active-badge' : 'draft-badge'}>{active ? 'Active' : 'Draft'}</span></div><h3>{goal.title}</h3><p className="goal-description">{goal.description || 'No description added.'}</p><div className="goal-schedule">{describeSchedule(goal)}{goal.timezone && <span className="muted"> · {goal.timezone}</span>}</div><div className="goal-date">{goal.target_date ? `Target: ${String(goal.target_date).slice(0, 10)}` : 'No target date set'}</div><div className="stake-area">{goal.stake_photo_id ? <><div className="stake-status"><span>Private stake saved</span><button className="text-button" onClick={() => setPreview(!preview)}>{preview ? 'Hide photo' : 'View photo'}</button></div>{preview && <img className="stake-preview" src={`/api/photos/${goal.stake_photo_id}`} alt={`Your private stake for ${goal.title}`} />}</> : <form onSubmit={upload}><label className="file-label">Stake photo<input name="photo" type="file" accept="image/jpeg,image/png,image/webp" required /></label><p className="field-help">JPEG, PNG, or WebP · up to 5 MB / 16 megapixels</p><button className="secondary wide" disabled={busy}>{busy ? 'Uploading…' : 'Save private photo'}</button></form>}
    {!active && (goal.stake_photo_id
      ? goal.frequency ? <button className="primary wide activate" onClick={activate} disabled={busy}>{busy ? 'Activating…' : 'Activate goal'}</button> : <p className="field-help activate-help">This goal was created before schedules existed, so it cannot be activated.</p>
      : <p className="field-help activate-help">A stake photo is required before this goal can be activated.</p>)}
    {error && <p className="error" role="alert">{error}</p>}</div>{active && <CheckInPanel goal={goal} />}</article>;
}

function CheckInPanel({ goal }) {
  const [progress, setProgress] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function load() {
    try { setProgress((await api(`/goals/${goal.id}/check-ins`)).progress); }
    catch (e) { setError(e.message); }
  }
  useEffect(() => { load(); }, [goal.id]);
  async function submit(event) {
    event.preventDefault(); setBusy(true); setError('');
    try { await api(`/goals/${goal.id}/check-ins`, { method: 'POST', body: new FormData(event.currentTarget) }); }
    catch (e) { setError(e.message); }
    // Reload either way: a refused check-in usually means the day closed or was already done.
    finally { await load(); setBusy(false); }
  }
  if (!progress) return <div className="check-in-area">{error ? <p className="error" role="alert">{error}</p> : <p className="muted" role="status">Loading check-ins…</p>}</div>;
  return <div className="check-in-area"><div className="check-in-status"><strong>{progress.todayDone ? 'Checked in today' : 'Not yet today'}</strong>{goal.frequency === 'weekly' && <span>{progress.thisWeekCount} of {progress.target} this week</span>}</div>
    {progress.canCheckInNow
      ? <form onSubmit={submit}><label className="file-label">Check-in photo<input name="photo" type="file" accept="image/jpeg,image/png,image/webp" required /></label><p className="field-help">Due by {formatDeadline(goal.deadline_time)} ({goal.timezone}) · one check-in per day</p><button className="primary wide" disabled={busy}>{busy ? 'Uploading…' : 'Check in'}</button></form>
      : <p className="field-help activate-help">{progress.todayDone ? 'You can check in again tomorrow.' : `Today's deadline of ${formatDeadline(goal.deadline_time)} has passed. You can check in again tomorrow.`}</p>}
    {error && <p className="error" role="alert">{error}</p>}</div>;
}
function ReportPhoto({ photoId }) {
  const [reason, setReason] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(event) {
    event.preventDefault();
    setBusy(true);
    setMessage('');

    try {
      await api(`/photos/${photoId}/reports`, {
        method: 'POST',
        body: { reason },
      });
      setMessage('Report submitted. Thank you.');
    } catch (error) {
      setMessage(error.message);
    } finally {
      setBusy(false);
    }
  }

  if (message === 'Report submitted. Thank you.') {
    return <p role="status">{message}</p>;
  }

  return (
    <form onSubmit={submit}>
      <label>
        Report this photo
        <select
          value={reason}
          onChange={event => setReason(event.target.value)}
          required
        >
          <option value="">Choose a reason</option>
          <option value="explicit_material">Explicit Material</option>
          <option value="self_harm">Self-harm</option>
          <option value="offensive">Offensive</option>
          <option value="not_contributing_to_goal">Not contributing to goal</option>
        </select>
      </label>
      <button className="secondary" disabled={busy || !reason}>
        {busy ? 'Submitting…' : 'Submit report'}
      </button>
      {message && <p role="alert">{message}</p>}
    </form>
  );
}
createRoot(document.getElementById('root')).render(<App />);
