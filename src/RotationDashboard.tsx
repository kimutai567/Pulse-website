import { useEffect, useState } from 'react';
import { ArrowDown, ArrowUp, CalendarDays, Check, CircleHelp, RefreshCw, ShieldCheck, Users } from 'lucide-react';
import { supabase } from './lib/supabase';
import { rotationPayoutAmount } from './lib/contributions';
import './RotationDashboard.css';

type Role = 'MEMBER' | 'ACCOUNTANT' | 'CHAIRMAN' | 'SYSTEM_ADMIN';
type Member = { userId: string; name: string };
type Payout = {
  id: string;
  member_id: string;
  cycle_number: number;
  payout_date: string | null;
  amount: number;
  status: 'SCHEDULED' | 'PENDING' | 'APPROVED' | 'PAID';
};

const money = (amount: number) => `KES ${amount.toLocaleString('en-KE')}`;

function formatPayoutDate(date: string) {
  return new Intl.DateTimeFormat('en-KE', {
    timeZone: 'Africa/Nairobi',
    dateStyle: 'medium',
  }).format(new Date(`${date}T12:00:00Z`));
}

export default function RotationDashboard({
  circleId,
  role,
  readOnly,
  weeklyContribution,
}: {
  circleId: string;
  role: Role;
  readOnly: boolean;
  weeklyContribution: number;
}) {
  const [members, setMembers] = useState<Member[]>([]);
  const [payouts, setPayouts] = useState<Payout[]>([]);
  const [memberOrder, setMemberOrder] = useState<string[]>([]);
  const [firstPayoutDate, setFirstPayoutDate] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [actionError, setActionError] = useState('');
  const [refresh, setRefresh] = useState(0);

  const canConfigure = role === 'SYSTEM_ADMIN' && !readOnly;
  const canRecordPayout = (role === 'SYSTEM_ADMIN' || role === 'ACCOUNTANT') && !readOnly;
  const memberNames = new Map(members.map((member) => [member.userId, member.name]));
  const canChangeSchedule = payouts.every((payout) => payout.status === 'SCHEDULED');

  useEffect(() => {
    let active = true;
    setLoading(true);
    setActionError('');

    void (async () => {
      try {
        if (!supabase) throw new Error('Supabase is not configured for this workspace.');
        const [membershipResult, payoutResult] = await Promise.all([
          supabase
            .from('circle_members')
            .select('user_id, joined_at')
            .eq('circle_id', circleId)
            .order('joined_at', { ascending: true }),
          supabase
            .from('rotation_payouts')
            .select('id, member_id, cycle_number, payout_date, amount, status')
            .eq('circle_id', circleId)
            .order('cycle_number', { ascending: true }),
        ]);
        if (membershipResult.error) throw new Error(membershipResult.error.message);
        if (payoutResult.error) throw new Error(payoutResult.error.message);

        const memberRows = membershipResult.data ?? [];
        const memberIds = memberRows.map((member) => member.user_id);
        const { data: profiles, error: profilesError } = memberIds.length
          ? await supabase.from('profiles').select('id, full_name').in('id', memberIds)
          : { data: [], error: null };
        if (profilesError) throw new Error(profilesError.message);

        const profileNames = new Map((profiles ?? []).map((profile) => [profile.id, profile.full_name]));
        const loadedMembers = memberRows.map((member) => ({
          userId: member.user_id,
          name: profileNames.get(member.user_id) ?? 'Circle member',
        }));
        const loadedPayouts = (payoutResult.data ?? []).map((payout) => ({
          ...payout,
          amount: Number(payout.amount),
          status: payout.status as Payout['status'],
        }));
        const scheduledOrder = [...loadedPayouts]
          .sort((left, right) => left.cycle_number - right.cycle_number)
          .map((payout) => payout.member_id);
        const orderSet = new Set(scheduledOrder);
        const fullOrder = [
          ...scheduledOrder.filter((memberId) => memberIds.includes(memberId)),
          ...memberIds.filter((memberId) => !orderSet.has(memberId)),
        ];

        if (!active) return;
        setMembers(loadedMembers);
        setPayouts(loadedPayouts);
        setMemberOrder(fullOrder.length ? fullOrder : memberIds);
        setFirstPayoutDate(loadedPayouts[0]?.payout_date ?? '');
      } catch (loadError) {
        if (!active) return;
        const message = loadError instanceof Error ? loadError.message : 'Could not load the rotation schedule.';
        setActionError(/payout_date|rotation_payouts/i.test(message)
          ? `Rotation setup is incomplete. Ask a database admin to apply Supabase migration 010. Details: ${message}`
          : message);
      } finally {
        if (active) setLoading(false);
      }
    })();

    return () => {
      active = false;
    };
  }, [circleId, refresh]);

  function moveMember(memberId: string, direction: -1 | 1) {
    setMemberOrder((current) => {
      const index = current.indexOf(memberId);
      const nextIndex = index + direction;
      if (index < 0 || nextIndex < 0 || nextIndex >= current.length) return current;
      const updated = [...current];
      [updated[index], updated[nextIndex]] = [updated[nextIndex], updated[index]];
      return updated;
    });
  }

  async function saveSchedule(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setActionError('');
    if (!supabase) {
      setActionError('Supabase is not configured for this workspace.');
      return;
    }
    if (!firstPayoutDate) {
      setActionError('Choose the first payout date before saving the rotation.');
      return;
    }
    if (memberOrder.length !== members.length || memberOrder.some((memberId) => !members.some((member) => member.userId === memberId))) {
      setActionError('The payout order must include every current circle member exactly once.');
      return;
    }

    setSaving(true);
    try {
      const { error } = await supabase.rpc('configure_rotation_schedule', {
        target_circle: circleId,
        recipient_order: memberOrder,
        first_payout_date: firstPayoutDate,
      });
      if (error) throw new Error(error.message);
      setRefresh((value) => value + 1);
    } catch (saveError) {
      const message = saveError instanceof Error ? saveError.message : 'Could not save the rotation schedule.';
      setActionError(/configure_rotation_schedule|PGRST202/i.test(message)
        ? `Rotation setup is incomplete. Ask a database admin to apply Supabase migration 010. Details: ${message}`
        : message);
    } finally {
      setSaving(false);
    }
  }

  async function markPayoutPaid(payoutId: string) {
    if (!supabase) {
      setActionError('Supabase is not configured for this workspace.');
      return;
    }
    const payout = payouts.find((item) => item.id === payoutId);
    if (!payout) {
      setActionError('The selected payout is no longer in the saved schedule. Refresh and try again.');
      return;
    }
    const recipient = memberNames.get(payout.member_id) ?? 'the scheduled member';
    if (!window.confirm(`Confirm the group has already paid ${money(payout.amount)} to ${recipient}? This only records the payout; it does not transfer money.`)) {
      return;
    }
    setActionError('');
    setSaving(true);
    try {
      const { error } = await supabase.rpc('mark_rotation_payout_paid', { target_payout: payoutId });
      if (error) throw new Error(error.message);
      setRefresh((value) => value + 1);
    } catch (payoutError) {
      const message = payoutError instanceof Error ? payoutError.message : 'Could not record the payout.';
      setActionError(/mark_rotation_payout_paid|PGRST202/i.test(message)
        ? `Rotation setup is incomplete. Ask a database admin to apply Supabase migration 010. Details: ${message}`
        : message);
    } finally {
      setSaving(false);
    }
  }

  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Nairobi',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());

  return (
    <div className="rotation-dashboard">
      {actionError && <p className="rotation-error" role="alert">{actionError}</p>}
      <section className="panel rotation-summary">
        <div className="panel-heading">
          <div>
            <div className="section-kicker">LIVE ROTATION · {members.length} MEMBERS</div>
            <h2>{money(weeklyContribution)} per member each week</h2>
          </div>
          <button className="icon-button" type="button" aria-label="Refresh rotation schedule" onClick={() => setRefresh((value) => value + 1)} disabled={loading || saving}>
            <RefreshCw size={16} />
          </button>
        </div>
        <p>Each KES 1,200 payment allocates KES 1,000 to the rotation and KES 200 to savings. The recipient also contributes to the KES {rotationPayoutAmount(members.length).toLocaleString('en-KE')} payout.</p>
        <div className="rotation-safety-note"><ShieldCheck size={15} /> M-Pesa payments and payouts are still matched and recorded manually. Pulse does not transfer money.</div>
      </section>

      {loading ? <section className="panel rotation-loading">Loading current members and saved payout schedule...</section> : (
        <>
          {canConfigure && (
            <section className="panel rotation-setup">
              <div className="panel-heading">
                <div>
                  <div className="section-kicker">SYSTEM ADMIN SETUP</div>
                  <h2>Choose recipient order and first payout date</h2>
                </div>
              </div>
              <p>Use the arrows to set the order agreed by your members. Payouts then follow weekly in this order.</p>
              <form onSubmit={(event) => void saveSchedule(event)}>
                <label className="rotation-date-label" htmlFor="rotation-first-date">First payout date</label>
                <input
                  id="rotation-first-date"
                  className="form-input rotation-date-input"
                  type="date"
                  min={today}
                  value={firstPayoutDate}
                  onChange={(event) => setFirstPayoutDate(event.target.value)}
                  required
                />
                <ol className="rotation-order-list">
                  {memberOrder.map((memberId, index) => (
                    <li key={memberId}>
                      <span className="rotation-order-number">{index + 1}</span>
                      <strong>{memberNames.get(memberId) ?? 'Circle member'}</strong>
                      <div className="rotation-order-actions">
                        <button type="button" className="icon-button" aria-label={`Move ${memberNames.get(memberId) ?? 'member'} earlier`} onClick={() => moveMember(memberId, -1)} disabled={index === 0 || saving}>
                          <ArrowUp size={15} />
                        </button>
                        <button type="button" className="icon-button" aria-label={`Move ${memberNames.get(memberId) ?? 'member'} later`} onClick={() => moveMember(memberId, 1)} disabled={index === memberOrder.length - 1 || saving}>
                          <ArrowDown size={15} />
                        </button>
                      </div>
                    </li>
                  ))}
                </ol>
                {members.length === 0 && <p className="rotation-empty">Invite members to this circle before configuring its rotation.</p>}
                {!canChangeSchedule && <p className="rotation-locked">The order is locked after a payout has started.</p>}
                <button className="button button-primary" type="submit" disabled={saving || members.length === 0 || !canChangeSchedule}>
                  <CalendarDays size={15} /> {saving ? 'Saving schedule...' : payouts.length ? 'Update rotation schedule' : 'Save rotation schedule'}
                </button>
              </form>
            </section>
          )}

          <section className="panel rotation-schedule-panel">
            <div className="panel-heading">
              <div>
                <div className="section-kicker">SAVED PAYOUT SCHEDULE</div>
                <h2>{payouts.length ? `${payouts.length} weekly payout${payouts.length === 1 ? '' : 's'}` : 'Rotation not scheduled yet'}</h2>
              </div>
              <span className="rotation-member-count"><Users size={14} /> {members.length} members</span>
            </div>
            {!payouts.length ? (
              <div className="rotation-empty-state">
                <CircleHelp size={18} />
                <p>{canConfigure
                  ? 'Set the agreed member order and first payout date above. No recipient or date is assumed.'
                  : 'The circle admin has not set the recipient order and first payout date yet.'}</p>
              </div>
            ) : (
              <div className="rotation-payout-list">
                {payouts.map((payout) => (
                  <article className="rotation-payout-row" key={payout.id}>
                    <span className="rotation-order-number">{payout.cycle_number}</span>
                    <div className="rotation-payout-recipient">
                      <strong>{memberNames.get(payout.member_id) ?? 'Former circle member'}</strong>
                      <span>{payout.payout_date ? formatPayoutDate(payout.payout_date) : 'Date not set'}</span>
                    </div>
                    <strong className="rotation-payout-total">{money(payout.amount)}</strong>
                    {payout.status === 'PAID'
                      ? <span className="table-status status-green"><Check size={12} /> Paid</span>
                      : canRecordPayout && payout.payout_date && payout.payout_date <= today
                        ? <button className="button button-quiet rotation-record-button" type="button" onClick={() => void markPayoutPaid(payout.id)} disabled={saving}>
                          {saving ? 'Saving...' : 'Record payout'}
                        </button>
                        : <span className="table-status status-amber">{payout.status}</span>}
                  </article>
                ))}
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
