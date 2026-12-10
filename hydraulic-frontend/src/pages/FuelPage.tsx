import { useRef, useState, type FormEvent, type ReactNode } from 'react';
import type {
  FuelCorrectionCreate, FuelCrossCheck, FuelIssue, FuelIssueCorrection, FuelIssueCreate, FuelIssueList,
  FuelMeterCheck, FuelReconciliation, FuelStats, FuelTank, FuelTankBootstrap, FuelTankDetail,
  FuelTankTransfer, FuelTankTransferBootstrap, FuelTankTransferCreate, FuelTankTransferList, FuelTransportRequest,
} from '@workshopone/shared-types';
import { useFuelMutation, useFuelQuery } from '../api/fuel';
import type { AssetOption } from '../api/jobCards';
import { WorkshopApiError } from '../api/workshopClient';
import { AssetPicker } from '../components/jobs/AssetPicker';
import { useUnifiedAuth } from '../components/shell/UnifiedAuthContext';

const panel = 'space-y-4 rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900';
const input = 'w-full rounded-lg border border-slate-300 bg-white px-3 py-2 dark:border-slate-700 dark:bg-slate-950';
const button = 'rounded-lg bg-indigo-600 px-3 py-2 font-medium text-white disabled:opacity-50';
const fuelTypes = ['AUTO_DIESEL', 'SUPER_DIESEL', 'PETROL_92', 'PETROL_95', 'KEROSENE'];
const litres = (value?: number | null) => value == null ? '—' : `${value.toLocaleString()} L`;
const money = (value?: number | null) => value == null ? '—' : `LKR ${(value / 100).toLocaleString()}`;
const today = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
const id = encodeURIComponent;
const text = (data: FormData, name: string) => String(data.get(name) ?? '').trim();
const number = (data: FormData, name: string) => text(data, name) === '' ? undefined : Number(text(data, name));
const options = (values: string[]) => values.map((value) => [value, value.replace(/_/g, ' ')] as const);
const tankOptions = (tanks: FuelTank[]) => tanks.map((tank) => [tank.id, `${tank.code} · ${tank.name}`] as const);

function useCanFuel() {
  const { me, role } = useUnifiedAuth();
  return (...caps: string[]) => role === 'admin' || caps.some((cap) => me?.caps?.includes(cap));
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className="block space-y-1 text-sm"><span className="font-medium">{label}</span>{children}</label>;
}

function Entry({ label, name, type = 'text', required, initial, min = 0 }: {
  label: string; name: string; type?: string; required?: boolean; initial?: string | number | null; min?: number;
}) {
  return <Field label={label}><input className={input} name={name} type={type} required={required} defaultValue={initial ?? ''}
    min={type === 'number' ? min : undefined} step={type === 'number' ? 'any' : undefined} /></Field>;
}

function Choice({ label, name, items, empty, value, onChange, initial, required }: {
  label: string; name?: string; items: ReadonlyArray<readonly [string, string]>; empty?: string;
  value?: string; onChange?: (value: string) => void; initial?: string; required?: boolean;
}) {
  return <Field label={label}><select className={input} name={name} value={value} defaultValue={initial}
    required={required} onChange={onChange && ((event) => onChange(event.target.value))}>
    {empty && <option value="">{empty}</option>}
    {items.map(([key, title]) => <option key={key} value={key}>{title}</option>)}
  </select></Field>;
}

function Feedback({ query }: { query: { isLoading: boolean; error: Error | null } }) {
  if (query.error) return <p role="alert" className="text-sm text-red-700 dark:text-red-300">{query.error.message}</p>;
  return query.isLoading ? <p role="status" className="text-sm text-slate-500">Loading…</p> : null;
}

function FuelForm({ path, label, payload, children, disabled = false }: {
  path: string; label: string; payload: (data: FormData) => object; children?: ReactNode; disabled?: boolean;
}) {
  const mutation = useFuelMutation();
  const last = useRef<{ body: string; key: string }>();
  const submitting = useRef(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled || submitting.current) return;
    const body = payload(new FormData(event.currentTarget));
    const serialized = JSON.stringify(body);
    if (last.current?.body !== serialized) last.current = { body: serialized, key: crypto.randomUUID() };
    submitting.current = true;
    try {
      await mutation.mutateAsync({ path, body, key: last.current.key });
      last.current = undefined;
    } catch (error) {
      if (error instanceof WorkshopApiError && error.status >= 400 && error.status < 500 && error.status !== 409) last.current = undefined;
    } finally {
      submitting.current = false;
    }
  }
  return <form onSubmit={submit} className="space-y-3">
    <fieldset disabled={mutation.isPending} className="space-y-3">
      {children && <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">{children}</div>}
      <button className={button} disabled={disabled || mutation.isPending}>{mutation.isPending ? 'Saving…' : label}</button>
    </fieldset>
    {mutation.error && <p role="alert" className="text-sm text-red-700 dark:text-red-300">{mutation.error.message}</p>}
    {mutation.isSuccess && <p role="status" className="text-sm text-green-700 dark:text-green-300">Saved.</p>}
  </form>;
}

function DataTable({ headers, rows }: { headers: string[]; rows: Array<{ key: string; cells: ReactNode[] }> }) {
  if (!rows.length) return <p className="text-sm text-slate-500">No matching records.</p>;
  return <div className="overflow-x-auto"><table className="w-full text-left text-sm">
    <thead><tr className="border-b dark:border-slate-700">{headers.map((title) => <th key={title} scope="col" className="whitespace-nowrap px-3 py-2">{title}</th>)}</tr></thead>
    <tbody>{rows.map((row) => <tr key={row.key} className="border-b dark:border-slate-800">{row.cells.map((cell, index) =>
      <td key={headers[index]} className="px-3 py-2">{cell ?? '—'}</td>)}</tr>)}</tbody>
  </table></div>;
}

function Overview() {
  const stats = useFuelQuery<FuelStats>('stats');
  const data = stats.data;
  return <section className={panel}>
    <h2 className="text-lg font-semibold">Fuel overview</h2>
    <Feedback query={stats} />
    {data && <dl className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
      {[
        ['Issued today', litres(data.today.total_litres)], ['Today’s issue cost', money(data.today.total_cost_cents)],
        ['Active tanks and bowsers', data.tanks.total_tanks], ['Stock on hand', litres(data.tanks.total_stock_litres)],
      ].map(([label, value]) => <div key={label}><dt className="text-sm text-slate-500">{label}</dt><dd className="text-xl font-semibold">{value}</dd></div>)}
    </dl>}
  </section>;
}

function TankStock() {
  const can = useCanFuel();
  const [selected, setSelected] = useState('');
  const tanks = useFuelQuery<FuelTankBootstrap>('tanks');
  const detail = useFuelQuery<FuelTankDetail>(`tanks/${id(selected)}`, {}, Boolean(selected));
  const reconciliation = useFuelQuery<FuelReconciliation>('tanks/reconciliation');
  return <div className="space-y-4">
    <section className={panel}>
      <h2 className="text-lg font-semibold">Tanks and bowsers</h2>
      <Feedback query={tanks} />
      {tanks.data && <DataTable headers={['Tank', 'Type', 'Site', 'Fuel', 'Balance', 'Capacity']} rows={tanks.data.tanks.map((tank) => ({
        key: tank.id, cells: [<button type="button" aria-pressed={selected === tank.id} className="font-medium text-indigo-700 underline dark:text-indigo-300" onClick={() => setSelected(tank.id)}>{tank.code} · {tank.name}</button>,
          tank.tank_type, tank.project_name, tank.fuel_type, litres(tank.current_litres), litres(tank.capacity_litres)],
      }))} />}
    </section>
    {selected && <section className={panel} key={selected}>
      <h2 className="text-lg font-semibold">{detail.data?.tank.name ?? selected}</h2>
      <Feedback query={detail} />
      {can('fuel.tanks.dip') && <FuelForm path={`tanks/${id(selected)}/dip`} label="Record dip" payload={(data) => ({ dipLitres: number(data, 'dip'), note: text(data, 'note') })}>
        <Entry label="Measured litres" name="dip" type="number" required /><Entry label="Dip note" name="note" />
      </FuelForm>}
      {can('fuel.tanks.refill') && <FuelForm path={`tanks/${id(selected)}/refill`} label="Receive delivery" payload={(data) => ({
        litres: number(data, 'litres'), supplier: text(data, 'supplier'), invoiceNumber: text(data, 'invoice'),
        costCents: Math.round((number(data, 'cost') ?? 0) * 100), deliveryDate: text(data, 'date') || undefined, note: text(data, 'note'),
      })}>
        <Entry label="Received litres" name="litres" type="number" min={0.01} required /><Entry label="Supplier" name="supplier" required />
        <Entry label="Invoice number" name="invoice" /><Entry label="Total cost (LKR)" name="cost" type="number" />
        <Entry label="Delivery date" name="date" type="date" initial={today()} /><Entry label="Delivery note" name="note" />
      </FuelForm>}
      {detail.data && <><h3 className="font-semibold">Dip history</h3>
        <DataTable headers={['Date', 'Measured', 'Book balance', 'Variance', 'Note']} rows={detail.data.dips.map((dip) => ({
          key: dip.id, cells: [dip.dip_date, litres(dip.dip_litres), litres(dip.computed_balance), litres(dip.variance_litres), dip.reconciled_note || dip.note],
        }))} />
        <h3 className="font-semibold">Deliveries</h3>
        <DataTable headers={['Date', 'Supplier', 'Invoice', 'Received', 'Cost']} rows={detail.data.deliveries.map((delivery) => ({
          key: delivery.id, cells: [delivery.delivery_date, delivery.supplier, delivery.invoice_number, litres(delivery.litres), money(delivery.cost_cents)],
        }))} />
      </>}
    </section>}
    <section className={panel}>
      <h2 className="text-lg font-semibold">Dip reconciliation</h2>
      <Feedback query={reconciliation} />
      {reconciliation.data && <>
        <p className="text-sm">{reconciliation.data.counts.unresolved_dip_count} unresolved dips · {reconciliation.data.counts.zero_stock_count} empty tanks</p>
        <DataTable headers={['Tank', 'Date', 'Variance', 'Reconcile']} rows={reconciliation.data.unresolved_dips.map((dip) => ({
          key: dip.id, cells: [dip.tank_name ?? dip.tank_id, dip.dip_date, litres(dip.variance_litres), can('fuel.tanks.manage', 'fuel.tanks.dip') &&
            <FuelForm path={`tanks/dips/${id(dip.id)}/reconcile`} label="Reconcile" payload={(data) => ({ note: text(data, 'note') })}>
              <Entry label="Reconciliation note" name="note" required />
            </FuelForm>],
        }))} />
      </>}
    </section>
  </div>;
}

function IssueForm() {
  const [asset, setAsset] = useState<AssetOption | null>(null);
  const [date, setDate] = useState(today);
  const [reading, setReading] = useState('');
  const [faulty, setFaulty] = useState(false);
  const [requestId, setRequestId] = useState('');
  const requests = useFuelQuery<{ requests: FuelTransportRequest[] }>('requests', { status: 'APPROVED', assetCode: asset?.code ?? '' }, Boolean(asset));
  const meter = useFuelQuery<FuelMeterCheck>('meter-check', { assetCode: asset?.code ?? '', issueDate: date, meterReading: faulty ? '' : reading }, Boolean(asset));
  const approvedRequests = requests.data?.requests.filter((request) => request.asset_id === asset?.id ||
    (request.asset_id == null && [asset?.code, asset?.ec_code, asset?.registration].some((code) => code?.toUpperCase() === request.asset_code.toUpperCase()))) ?? [];
  const linked = approvedRequests.find((request) => request.id === requestId);
  return <section className={panel}>
    <h2 className="text-lg font-semibold">Record vehicle fuel issue</h2>
    <AssetPicker onSelect={(selected) => { setAsset(selected); setRequestId(''); setReading(''); }} />
    {asset && <p className="text-sm">Selected asset <a className="font-semibold underline" href={`#/assets/${asset.id}`}>{asset.code}</a></p>}
    <Feedback query={requests} />
    <Feedback query={meter} />
    {meter.data?.previous && <p className="text-sm">Previous reading {meter.data.previous.value} {meter.data.asset?.meter_type} ({meter.data.previous.reading_date.slice(0, 10)})</p>}
    {meter.data?.warning && <p role="status" className="text-sm text-amber-700 dark:text-amber-300">{meter.data.warning}</p>}
    <FuelForm key={asset?.id} path="issues" label="Record issue"
      disabled={!asset || !linked || !meter.data?.found || (!faulty && !meter.data.ok)}
      payload={(data): FuelIssueCreate => ({
        assetCode: asset?.code ?? '', fuelRequestId: linked?.id, sourceTankId: linked?.target_tank_id ?? undefined,
        fuelType: linked?.fuel_type ?? '', litres: number(data, 'litres') ?? 0,
        issueDate: date || undefined, meterReading: faulty || !reading ? undefined : Number(reading),
        meterType: meter.data?.asset?.meter_type, meterFaulty: faulty, meterFaultReason: text(data, 'fault') || undefined,
        driverName: text(data, 'driver') || undefined, runningChartNo: text(data, 'chart') || undefined,
      })}>
      <Choice label="Approved request" empty="Choose approved request" value={requestId} onChange={(value) => {
          const request = approvedRequests.find((entry) => entry.id === value);
          setRequestId(value);
          setReading(request?.meter_reading == null ? '' : String(request.meter_reading));
          setFaulty(Boolean(request?.meter_faulty));
        }}
        items={approvedRequests.map((request) => [request.id, `${request.id} · ${litres(request.approved_litres ?? request.requested_litres)}`])} />
      <Entry key={requestId} label="Issued litres" name="litres" type="number" min={0.01} required initial={linked?.approved_litres ?? linked?.requested_litres} />
      <Field label="Issue date"><input className={input} type="date" value={date} onChange={(event) => setDate(event.target.value)} /></Field>
      {!faulty && <Field label={`Meter reading (${meter.data?.asset?.meter_type ?? 'KM or HOURS'})`}>
        <input className={input} type="number" min="0" step="any" value={reading} onChange={(event) => setReading(event.target.value)} />
      </Field>}
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={faulty} onChange={(event) => setFaulty(event.target.checked)} />Faulty meter</label>
      {faulty && <Entry key={requestId} label="Meter fault reason" name="fault" initial={linked?.meter_fault_reason} required />}
      <Entry label="Driver" name="driver" /><Entry label="Running chart number" name="chart" />
    </FuelForm>
  </section>;
}

function CorrectionForm({ issue }: { issue: FuelIssue }) {
  const [type, setType] = useState<'EDIT' | 'VOID'>('EDIT');
  return <section className={panel}>
    <h2 className="font-semibold">Correction for {issue.issue_no} · {issue.asset_code}</h2>
    <FuelForm path="corrections" label="Request correction" payload={(data): FuelCorrectionCreate => ({
      fuelIssueId: issue.id, correctionType: type, reason: text(data, 'reason'), newLitres: number(data, 'litres'),
      newMeter: number(data, 'meter'), newIssueDate: text(data, 'date') || undefined,
    })}>
      <Choice label="Correction type" items={options(['EDIT', 'VOID'])} value={type} onChange={(value) => setType(value === 'VOID' ? 'VOID' : 'EDIT')} />
      {type === 'EDIT' && <>
        <Entry label="Corrected litres" name="litres" type="number" min={0.01} />
        <Entry label="Corrected meter reading" name="meter" type="number" />
        <Entry label="Corrected issue date" name="date" type="date" />
      </>}
      <Entry label="Reason" name="reason" required />
    </FuelForm>
  </section>;
}

function Corrections() {
  const can = useCanFuel();
  const { me, role } = useUnifiedAuth();
  const [status, setStatus] = useState('PENDING');
  const query = useFuelQuery<{ corrections: FuelIssueCorrection[] }>('corrections', { status });
  return <section className={panel}>
    <h2 className="font-semibold">Fuel corrections</h2>
    <Choice label="Status" items={options(['ALL', 'PENDING', 'APPROVED', 'REJECTED'])} value={status} onChange={setStatus} />
    <Feedback query={query} />
    {query.data && <DataTable headers={['Issue', 'Type', 'Reason', 'Litres', 'Meter', 'Status', 'Review']} rows={query.data.corrections.map((correction) => ({
      key: correction.id, cells: [correction.issue_no ?? correction.fuel_issue_id, correction.correction_type, correction.reason,
        `${litres(correction.before_litres)} → ${litres(correction.after_litres)}`,
        `${correction.before_meter ?? '—'} → ${correction.after_meter ?? '—'}`, correction.status,
        correction.status === 'PENDING' && can('fuel.approve_correction', 'fuel.correct') && (role === 'admin' || Number(me?.id) !== Number(correction.requested_by))
          ? <FuelForm path={`corrections/${id(correction.id)}/review`} label="Save review" payload={(data) => ({ action: text(data, 'action'), reviewNote: text(data, 'note') })}>
            <Choice label="Decision" name="action" items={options(['APPROVE', 'REJECT'])} empty="Choose" required />
            <Entry label="Review note" name="note" />
          </FuelForm> : correction.review_note],
    }))} />}
  </section>;
}

function Ledger() {
  const can = useCanFuel();
  const [offset, setOffset] = useState(0);
  const [filters, setFilters] = useState<Record<string, string>>({});
  const [correction, setCorrection] = useState<FuelIssue | null>(null);
  const tanks = useFuelQuery<FuelTankBootstrap>('tanks');
  const ledger = useFuelQuery<FuelIssueList>('issues', { ...filters, limit: 25, offset });
  function filter(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    setFilters(Object.fromEntries(Array.from(data.keys(), (key) => [key, text(data, key)])));
    setOffset(0);
  }
  return <div className="space-y-4">
    <section className={panel}>
      <h2 className="font-semibold">Vehicle fuel ledger</h2>
      <form className="grid items-end gap-3 sm:grid-cols-3 xl:grid-cols-4" onSubmit={filter}>
        <Entry label="Search vehicle, issue or driver" name="search" />
        <Entry label="From date" name="fromDate" type="date" /><Entry label="To date" name="toDate" type="date" />
        <Choice label="Tank" name="tankId" items={tankOptions(tanks.data?.tanks ?? [])} empty="All tanks" />
        <Choice label="Fuel type" name="fuelType" items={options(fuelTypes)} empty="All fuel types" />
        <Choice label="Source" name="sourceType" items={options(['DIRECT_BILLED', 'MANUAL', 'BOWSER', 'STATION'])} empty="All sources" />
        <label className="flex items-center gap-2 py-2 text-sm"><input type="checkbox" name="showVoided" value="1" />Include voided issues</label>
        <button className={button}>Apply filters</button>
      </form>
      <Feedback query={ledger} />
      {ledger.data && <>
        <DataTable headers={['Issue', 'Date', 'Asset', 'Tank / site', 'Fuel', 'Litres', 'Cost', 'Meter', 'Status', 'Action']}
          rows={ledger.data.rows.map((issue) => ({ key: issue.id, cells: [issue.issue_no, issue.issue_date.slice(0, 10),
            issue.asset_id ? <a className="underline" href={`#/assets/${issue.asset_id}`}>{issue.asset_display ?? issue.asset_code}</a> : issue.asset_display ?? issue.asset_code, [issue.tank_name, issue.project_name].filter(Boolean).join(' / ') || null, issue.fuel_type,
            litres(issue.litres), money(issue.total_cost_cents), issue.meter_faulty ? 'Faulty' : issue.meter_reading == null ? '—' : `${issue.meter_reading} ${issue.meter_type}`,
            issue.is_voided || issue.voided ? 'Voided' : issue.cross_check_status || 'Issued',
            !(issue.is_voided || issue.voided) && can('fuel.correction.request', 'fuel.issue', 'fuel.correct') &&
              <button type="button" className="text-indigo-700 underline dark:text-indigo-300" onClick={() => setCorrection(issue)}>Correct</button>,
          ] }))} />
        <div className="flex items-center gap-3 text-sm">
          <button className={button} disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - 25))}>Previous</button>
          <span>{ledger.data.total ? offset + 1 : 0}–{Math.min(offset + 25, ledger.data.total)} of {ledger.data.total}</span>
          <button className={button} disabled={offset + 25 >= ledger.data.total} onClick={() => setOffset(offset + 25)}>Next</button>
        </div>
      </>}
    </section>
    {correction && <CorrectionForm key={correction.id} issue={correction} />}
  </div>;
}

function TransferActions({ transfer, bowsers }: { transfer: FuelTankTransfer; bowsers: FuelTankTransferBootstrap['bowsers'] }) {
  const can = useCanFuel();
  const path = `tank-transfers/${id(transfer.id)}`;
  const [action, setAction] = useState('');
  const pending = transfer.status === 'PENDING';
  const approved = transfer.status === 'APPROVED';
  const inTransit = transfer.status === 'IN_TRANSIT';
  const review = (pending || approved) && can('fuel.approve_request', 'fuel.approve', 'fuel.tanks.manage', 'fuel.transfer');
  const handleStock = can('fuel.issue', 'fuel.transfer', 'fuel.tanks.refill', 'fuel.tanks.manage');
  const cancel = inTransit ? can() : (pending || approved) && can('fuel.transport.request', 'fuel.request', 'fuel.approve_request', 'fuel.approve', 'fuel.transfer', 'fuel.void', 'fuel.issue', 'fuel.tanks.refill');
  const actions = [review && 'review', approved && handleStock && 'dispatch', inTransit && handleStock && 'receive', cancel && 'cancel']
    .filter((value): value is string => Boolean(value));
  if (!actions.length) return null;
  const selected = actions.includes(action) ? action : '';
  return <div className="min-w-52 space-y-2">
    <Choice label="Transfer action" items={options(actions)} value={selected} onChange={setAction} empty="Choose action" />
    {selected === 'review' && <FuelForm path={`${path}/review`} label="Save review" payload={(data) => ({
      action: text(data, 'decision'), approvedLitres: number(data, 'litres'), reviewNote: text(data, 'note'), rejectionReason: text(data, 'note'),
      bowserAssetId: number(data, 'bowser'), driverName: text(data, 'driver') || undefined,
    })}>
      <Choice label="Decision" name="decision" items={options(['APPROVE', 'REJECT'])} empty="Choose" required />
      <Entry label="Approved litres" name="litres" type="number" min={0.01} initial={transfer.approved_litres ?? transfer.requested_litres} />
      <Choice label="Bowser" name="bowser" items={bowsers.map((bowser) => [String(bowser.id), bowser.display])} empty="Keep current bowser" />
      <Entry label="Driver" name="driver" initial={transfer.driver_name} /><Entry label="Review note or rejection reason" name="note" />
    </FuelForm>}
    {selected === 'dispatch' && <FuelForm path={`${path}/dispatch`} label="Confirm dispatch" payload={(data) => ({
      dispatchedLitres: number(data, 'litres'), bowserAssetId: number(data, 'bowser'), driverName: text(data, 'driver') || undefined,
      sealNo: text(data, 'seal'), dispatchNote: text(data, 'note'), dispatchDate: text(data, 'date') || undefined,
    })}>
      <Entry label="Dispatched litres" name="litres" type="number" min={0.01} required initial={transfer.approved_litres} />
      <Choice label="Bowser" name="bowser" items={bowsers.map((bowser) => [String(bowser.id), bowser.display])} empty="Keep current bowser" />
      <Entry label="Driver" name="driver" initial={transfer.driver_name} /><Entry label="Dispatch seal" name="seal" />
      <Entry label="Dispatch date" name="date" type="date" initial={today()} /><Entry label="Dispatch note" name="note" />
    </FuelForm>}
    {selected === 'receive' && <FuelForm path={`${path}/receive`} label="Confirm receipt" payload={(data) => ({
      receivedLitres: number(data, 'litres'), receiveSealNo: text(data, 'seal'), receiveNote: text(data, 'note'), receivedDate: text(data, 'date') || undefined,
    })}>
      <Entry label="Received litres" name="litres" type="number" min={0.01} required initial={transfer.dispatched_litres} />
      <Entry label="Receipt seal" name="seal" /><Entry label="Receipt date" name="date" type="date" initial={today()} /><Entry label="Receipt note" name="note" />
    </FuelForm>}
    {selected === 'cancel' && <FuelForm path={`${path}/cancel`} label="Cancel transfer" payload={(data) => ({ reason: text(data, 'reason') })}>
      <Entry label="Cancellation reason" name="reason" required />
    </FuelForm>}
  </div>;
}

function Transfers() {
  const can = useCanFuel();
  const [status, setStatus] = useState('ALL');
  const [source, setSource] = useState('');
  const bootstrap = useFuelQuery<FuelTankTransferBootstrap>('tank-transfers/bootstrap');
  const list = useFuelQuery<FuelTankTransferList>('tank-transfers', { status });
  const selectedSource = bootstrap.data?.sourceTanks.find((tank) => tank.id === source);
  return <div className="space-y-4">
    {can('fuel.transport.request', 'fuel.request', 'fuel.transfer', 'fuel.tanks.refill', 'fuel.issue') && <section className={panel}>
      <h2 className="font-semibold">Request a tank transfer</h2>
      <Feedback query={bootstrap} />
      {bootstrap.data && <FuelForm path="tank-transfers" label="Submit transfer request" disabled={!source} payload={(data): FuelTankTransferCreate => ({
        sourceTankId: source, destTankId: text(data, 'dest'), requestedLitres: number(data, 'litres') ?? 0,
        fuelType: selectedSource?.fuel_type, requestedDate: text(data, 'date') || undefined,
        bowserAssetId: number(data, 'bowser'), driverName: text(data, 'driver'), reason: text(data, 'reason'),
      })}>
        <Choice label="Source tank" items={tankOptions(bootstrap.data.sourceTanks)} value={source} onChange={setSource} empty="Select source" required />
        <Choice key={source} label="Destination tank" name="dest" items={tankOptions(bootstrap.data.destTanks.filter((tank) => tank.id !== source))} empty="Select destination" required />
        <Entry label="Requested litres" name="litres" type="number" min={0.01} required />
        <Entry label="Request date (defaults to today)" name="date" type="date" />
        <Choice label="Bowser" name="bowser" items={bootstrap.data.bowsers.map((bowser) => [String(bowser.id), bowser.display])} empty="Unassigned" />
        <Entry label="Driver" name="driver" /><Entry label="Reason" name="reason" />
      </FuelForm>}
    </section>}
    <section className={panel}>
      <h2 className="font-semibold">Bulk tank transfers</h2>
      <Choice label="Status" items={options(['ALL', 'PENDING', 'APPROVED', 'IN_TRANSIT', 'RECEIVED', 'REJECTED', 'CANCELLED'])} value={status} onChange={setStatus} />
      <Feedback query={list} />
      {list.data && <DataTable headers={['Transfer', 'Request date', 'Source / destination', 'Status', 'Requested / approved', 'Dispatch / receipt', 'Variance', 'Bowser / driver', 'Action']}
        rows={list.data.transfers.map((transfer) => ({ key: transfer.id, cells: [transfer.transfer_no, transfer.requested_at.slice(0, 10),
          `${transfer.source_tank_name ?? transfer.source_tank_id} → ${transfer.dest_tank_name ?? transfer.dest_tank_id}`, transfer.status,
          `${litres(transfer.requested_litres)} / ${litres(transfer.approved_litres)}`, `${litres(transfer.dispatched_litres)} / ${litres(transfer.received_litres)}`,
          litres(transfer.variance_litres), [transfer.bowser_display ?? transfer.bowser_code, transfer.driver_name].filter(Boolean).join(' / ') || null,
          <TransferActions transfer={transfer} bowsers={bootstrap.data?.bowsers ?? []} />],
        }))} />}
    </section>
  </div>;
}

function TransportAccounting() {
  const [filters, setFilters] = useState<Record<string, string>>({});
  const report = useFuelQuery<FuelCrossCheck>('cross-check', filters);
  function filter(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    setFilters(Object.fromEntries(Array.from(data.keys(), (key) => [key, text(data, key)])));
  }
  return <section className={panel}>
    <h2 className="font-semibold">Transport fuel cross-check</h2>
    <form onSubmit={filter} className="grid items-end gap-3 sm:grid-cols-2 xl:grid-cols-5">
      <Entry label="Search vehicle or chart" name="search" />
      <Entry label="From date" name="fromDate" type="date" /><Entry label="To date" name="toDate" type="date" />
      <Choice label="Cross-check status" name="flag" empty="All statuses" items={options(['OVER_RECOMMENDED', 'UNDER_RECOMMENDED', 'OVER_REQUESTED', 'METER_MISMATCH', 'METER_FAULTY'])} />
      <button className={button}>Apply filters</button>
    </form>
    <Feedback query={report} />
    {report.data && <>
      <p className="text-sm">{report.data.summary.fulfilledCount} of {report.data.summary.totalRequests} requests issued · {report.data.summary.flaggedCount} flagged · {litres(report.data.summary.totalActualLitres)} issued</p>
      <a className="text-sm text-indigo-700 underline dark:text-indigo-300" href={`/api/fuel/cross-check.xlsx?${new URLSearchParams(Object.entries(filters).filter(([, value]) => value))}`}>Download Excel report</a>
      <DataTable headers={['Date', 'Asset / site', 'Running chart', 'Request status', 'Issue', 'Recommended', 'Requested', 'Issued', 'Cost', 'Consumption', 'Cross-check']}
        rows={report.data.rows.map((row) => ({ key: `${row.request_id}-${row.issue_no ?? ''}`, cells: [row.request_date, `${row.asset_display ?? row.asset_code} / ${row.project_name}`, row.running_chart_no,
          row.request_status, row.issue_no, litres(row.recommended_litres), litres(row.requested_litres), litres(row.actual_litres), money(row.total_cost_cents),
          row.actual_consumption_display, row.cross_check_status],
        }))} />
    </>}
  </section>;
}

function FuelIssueDetail({ issueId }: { issueId: string }) {
  const query = useFuelQuery<{ issue: FuelIssue }>(`issues/${id(issueId)}`);
  const can = useCanFuel();
  const issue = query.data?.issue;
  return <div className="space-y-4">
    <a href="#/fuel/ledger" className="underline">Fuel ledger</a>
    <Feedback query={query} />
    {issue && <section className={panel}>
      <h2 className="text-lg font-semibold">{issue.issue_no}</h2>
      <p>{issue.issue_date} ? {litres(issue.litres)} ? {money(issue.total_cost_cents)}</p>
      {issue.asset_id ? <a className="underline" href={`#/assets/${issue.asset_id}`}>{issue.asset_code}</a> : <p>{issue.asset_code}</p>}
      <p>{issue.tank_name ?? issue.fuel_type} ? Meter {issue.meter_reading ?? '?'} {issue.meter_type}</p>
    </section>}
    {issue && !issue.is_voided && !issue.voided && can('fuel.correction.request', 'fuel.issue', 'fuel.correct') && <CorrectionForm issue={issue} />}
  </div>;
}

export function FuelPage({ route }: { route: string }) {
  const can = useCanFuel();
  const tabs = [
    { path: 'fuel', label: 'Overview', component: Overview, visible: can('fuel.view', 'fuel.console.view', 'fuel.reports.view') },
    { path: 'fuel/tanks', label: 'Tanks & bowsers', component: TankStock, visible: can('fuel.tanks.view', 'fuel.tanks.dip', 'fuel.tanks.refill', 'fuel.tanks.manage', 'fuel.console.view') },
    { path: 'fuel/transfers', label: 'Bulk transfers', component: Transfers, visible: can('fuel.transport.view', 'fuel.transport.request', 'fuel.view', 'fuel.console.view', 'fuel.tanks.view', 'fuel.transfer') },
    { path: 'fuel/issues', label: 'Issue fuel', component: IssueForm, visible: can('fuel.issue') },
    { path: 'fuel/ledger', label: 'Fuel ledger', component: Ledger, visible: can('fuel.view', 'fuel.console.view', 'fuel.issue') },
    { path: 'fuel/corrections', label: 'Corrections', component: Corrections, visible: can('fuel.view', 'fuel.console.view', 'fuel.correction.request', 'fuel.approve_correction') },
    { path: 'fuel/transport', label: 'Transport accounting', component: TransportAccounting, visible: can('fuel.transport.crosscheck', 'fuel.reports.view') },
  ].filter((tab) => tab.visible);
  const active = tabs.find((tab) => tab.path === route) ?? (route === 'fuel' ? tabs[0] : undefined);
  const View = active?.component;
  const issueId = /^fuel\/issues\/([\w-]+)$/.exec(route)?.[1];
  return <div className="space-y-4">
    <nav aria-label="Fuel navigation" className="flex flex-wrap gap-2">
      {tabs.map((tab) => <a key={tab.path} href={`#/${tab.path}`} aria-current={tab === active ? 'page' : undefined}
        className={tab === active ? button : 'rounded-lg border border-slate-300 px-3 py-2 text-sm dark:border-slate-700'}>{tab.label}</a>)}
    </nav>
    {issueId ? <FuelIssueDetail key={issueId} issueId={issueId} /> : View ? <View /> : <p className={panel}>This Fuel view is unavailable for your account.</p>}
  </div>;
}
