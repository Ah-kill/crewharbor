import { useEffect, useState, type ReactNode } from 'react';
import type { PushDevices } from '../api';
import { isAndroid, isInstalled } from '../device';
import { useAction, useResource } from '../hooks';
import { pushSupport, removeDevice, switchOn, thisDevice } from '../push';

/** Settings: whether this phone or browser is told when Claude needs its user. */
export function NotificationsCard() {
  const push = useResource<PushDevices>('/me/push');
  const support = pushSupport();
  /** This browser's id on the list; undefined until it is known. */
  const [current, setCurrent] = useState<string | null>();
  const [blocked, setBlocked] = useState(() => support === 'yes' && Notification.permission === 'denied');

  useEffect(() => {
    if (!push.data) return;
    let stop = false;
    const find = support === 'yes' ? thisDevice(push.data) : Promise.resolve(null);
    void find.catch(() => null).then((id) => { if (!stop) setCurrent(id); });
    return () => { stop = true; };
  }, [push.data, support]);

  const toggle = useAction(async (on: boolean) => {
    if (on) await switchOn(push.data!.publicKey);
    else await removeDevice(current!);
    setBlocked(Notification.permission === 'denied');
    await push.reload();
  });
  const remove = useAction(async (id: string) => {
    await removeDevice(id);
    await push.reload();
  });

  let control: ReactNode;
  if (support === 'needs-https') {
    control = <p className="push-note">Notifications need a secure address. Open this site with <code>https://</code> to switch them on.</p>;
  } else if (support === 'needs-install') {
    control = (
      <div className="push-note">
        On iPhone and iPad, notifications work once this site is on your Home Screen:
        <ol>
          <li>Tap <b>Share</b> in Safari and choose <b>Add to Home Screen</b>.</li>
          <li>Open it from the new icon and sign in.</li>
          <li>Come back to this page and switch notifications on.</li>
        </ol>
      </div>
    );
  } else if (support === 'no') {
    control = <p className="push-note">This browser cannot receive notifications. Use a current version of Chrome, Edge, Firefox or Safari. An iPhone or iPad needs iOS 16.4 or later.</p>;
  } else if (blocked) {
    control = <p className="push-note" role="status">Notifications are blocked for this site. Allow them in the settings of your browser or phone, then reload this page.</p>;
  } else {
    control = (
      <label className="switch">
        <span>Notify me on this device</span>
        <input type="checkbox" role="switch" checked={toggle.pending ? !current : !!current} disabled={!push.data || current === undefined || toggle.pending}
          onChange={(e) => void toggle.run(e.target.checked)} />
      </label>
    );
  }
  const error = toggle.error ?? remove.error ?? push.error?.message;

  return (
    <section className="card stack" aria-labelledby="notifications-title">
      <div>
        <h2 id="notifications-title" style={{ marginBottom: 4 }}>Notifications</h2>
        <p className="muted" style={{ margin: 0 }}>
          When Claude needs your approval it stops and waits, and after 15 minutes without an answer the request is refused.
          Get a notification when that happens, and when a run of more than a minute ends.
        </p>
      </div>
      {control}
      {error && <div className="error" role="alert">{error}</div>}
      {push.data && push.data.devices.length > 0 && (
        <ul className="device-list" aria-label="Devices with notifications">
          {push.data.devices.map((d) => (
            <li key={d.id} className="device">
              <div className="device-info">
                <div className="device-name">{d.label}{d.id === current && <span className="badge ok">This device</span>}</div>
                <div className="muted device-meta">on since {new Date(d.createdAt).toLocaleDateString()}</div>
              </div>
              {d.id !== current && (
                <button className="small danger" aria-label={`Stop notifications on ${d.label}`} disabled={remove.pending} onClick={() => void remove.run(d.id)}>Remove</button>
              )}
            </li>
          ))}
        </ul>
      )}
      <p className="muted" style={{ margin: 0, fontSize: 13 }}>
        The details are loaded from this server. Google, Apple, Microsoft or Mozilla only pass on that there is something new. Signing out switches notifications off on that device.
        {support === 'yes' && isAndroid() && !isInstalled() && <> To open this site from an icon like an app, choose <b>Install app</b> or <b>Add to Home screen</b> in the browser menu.</>}
      </p>
    </section>
  );
}
