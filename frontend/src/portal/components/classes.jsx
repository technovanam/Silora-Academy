// ============================================================
// CLASS (MEETING) COMPONENTS – cards, week calendar, forms
// ============================================================
import React, { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { CalendarDays, ChevronLeft, ChevronRight, Clock, PenLine, Repeat, RotateCcw, Trash2, Users, Video } from "lucide-react";
import { api } from "../lib/api.js";
import { canTeach } from "../lib/assign.js";
import { SubjectSelect } from "../lib/subjects.jsx";
import { fmtDay, fmtDuration, fmtTime, fromLocalInput, toLocalInput, plural } from "../lib/format.js";
import { Badge, Button, Dialog, Field, Input, Notice, Segmented, Select, Textarea, cx, useUi } from "../ui/index.jsx";

export const MAX_GROUP = 30; // same as MAX_CLASS_SIZE on the backend
export const OPEN_EARLY_MIN = 15; // the class can be joined this long before it starts (OPEN_EARLY_MIN on the backend)
// A class ends automatically at its scheduled end (start + duration), so it can't be joined after that

// Where a class is in time: "upcoming", "live" (between start and end), "overtime"
// (up to 30 minutes after the end) or "ended"
export function classState(m, now = Date.now()) {
  if (m.status === "cancelled") return "cancelled";
  const start = new Date(m.startAt).getTime();
  const end = new Date(m.endAt).getTime();
  if (now > end + 30 * 60000) return "ended";
  if (now < start) return "upcoming";
  return now <= end ? "live" : "overtime";
}

const STATUS = {
  scheduled: ["blue", "Scheduled"],
  completed: ["gray", "Completed"],
  cancelled: ["red", "Cancelled"],
};
export function ClassStatus({ m }) {
  const js = classState(m);
  if (m.status === "scheduled" && (js === "live" || js === "overtime"))
    return (
      <Badge tone="red" dot>
        In progress
      </Badge>
    );
  const [tone, label] = STATUS[m.status] || ["gray", m.status];
  return <Badge tone={tone}>{label}</Badge>;
}

export function useNow(intervalMs = 30000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}

// Opens the live class screen. Students and teachers can join from 15 minutes before
// the start; admins (allowEarly) at any time.
export function JoinButton({ m, size = "md", className, allowEarly }) {
  const navigate = useNavigate();
  const now = useNow();
  const start = new Date(m.startAt).getTime();
  const end = new Date(m.endAt).getTime();
  if (m.status === "cancelled" || now >= end) return null;
  const opens = start - OPEN_EARLY_MIN * 60000;
  const open = allowEarly || now >= opens;
  const live = now >= start && now <= end;
  const mins = Math.ceil((opens - now) / 60000);
  const wait = mins > 60 * 24 ? `Opens ${fmtDay(new Date(opens))}` : `Opens in ${mins > 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins} min`}`;
  return (
    <Button size={size} className={className} icon={Video} variant={live ? "success" : "primary"} disabled={!open} title={open ? "" : `Opens ${OPEN_EARLY_MIN} minutes before the start`} onClick={(e) => (e.stopPropagation(), navigate(`/portal/class/${m.id}`))}>
      {open ? (live ? "Join now" : "Join class") : wait}
    </Button>
  );
}

// Who joined the live class and for how long (teachers and admins)
export function LiveAttendance({ meeting }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => {
    let dead = false;
    api
      .get(`/meetings/${meeting.id}/live/attendance`)
      .then((r) => !dead && setData(r))
      .catch((e) => !dead && setError(e));
    return () => {
      dead = true;
    };
  }, [meeting.id]);
  if (error) return <p className="text-sm text-rose-600">{error.message}</p>;
  if (!data) return <p className="text-sm text-muted">Loading attendance…</p>;
  if (!data.started) return <p className="text-sm text-muted">The live class hasn't been started yet.</p>;
  const came = data.students.filter((s) => s.joined).length;
  return (
    <div>
      <p className="text-sm text-muted">
        {came} of {data.students.length} joined{data.live ? " · class is live now" : ""}
      </p>
      <ul className="mt-2 divide-y divide-line rounded-xl border border-line">
        {data.students.map((s) => (
          <li key={s.userId} className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
            <span className="truncate text-ink">{s.name}</span>
            {s.joined ? (
              <span className="shrink-0 text-slate-600">
                {s.inClassNow && <Badge tone="green">In class</Badge>} {s.minutes} min · joined {fmtTime(s.firstJoinedAt)}
              </span>
            ) : (
              <Badge tone="red">Absent</Badge>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

export function ClassRow({ m, showStudents = true, showTeacher = false, actions, onClick }) {
  const d = new Date(m.startAt);
  return (
    <div className={cx("flex flex-col gap-4 rounded-2xl border border-line bg-white p-4 sm:flex-row sm:items-center", m.status === "cancelled" && "opacity-70", onClick && "cursor-pointer transition hover:border-slate-300 hover:shadow-sm")} onClick={onClick}>
      <div className="flex min-w-0 flex-1 items-center gap-4">
        <div className="flex h-14 w-14 shrink-0 flex-col items-center justify-center rounded-2xl bg-navy text-white">
          <span className="text-[11px] font-semibold uppercase text-brand">{d.toLocaleDateString("en-IN", { month: "short" })}</span>
          <span className="text-xl font-bold leading-none">{d.getDate()}</span>
        </div>
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <p className={cx("truncate font-semibold text-navy", m.status === "cancelled" && "line-through")}>{m.title}</p>
            <ClassStatus m={m} />
            {m.isGroup && (
              <Badge tone="violet">
                <Users className="h-3 w-3" /> Group
              </Badge>
            )}
            {m.pendingRequest && <Badge tone="amber">{m.pendingRequest.type === "cancel" ? "Cancel requested" : "Reschedule requested"}</Badge>}
            {m.titlePending && m.students && m.status !== "cancelled" && <Badge tone="amber">Title needed</Badge>}
          </div>
          <p className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-sm text-muted">
            <span className="inline-flex items-center gap-1">
              <Clock className="h-3.5 w-3.5" /> {fmtDay(m.startAt)} · {fmtTime(m.startAt)} – {fmtTime(m.endAt)}
            </span>
            {m.subject && <span>{m.subject}</span>}
            {showTeacher && <span>with {m.teacherName}</span>}
            {m.seriesCount > 1 && (
              <span className="inline-flex items-center gap-1" title={m.repeatLabel}>
                <Repeat className="h-3.5 w-3.5" /> {m.seriesIndex} of {m.seriesCount}
              </span>
            )}
          </p>
          {showStudents && m.students?.length > 0 && <p className="mt-0.5 truncate text-xs text-slate-500">{m.students.map((s) => s.name).join(", ")}</p>}
          {m.status === "cancelled" && m.cancelledReason && <p className="mt-0.5 text-xs text-rose-600">Reason: {m.cancelledReason}</p>}
          {m.previousStartAt && m.status === "scheduled" && <p className="mt-0.5 text-xs text-amber-700">Moved from {fmtDay(m.previousStartAt)} {fmtTime(m.previousStartAt)}</p>}
        </div>
      </div>
      {actions && (
        <div className="flex flex-wrap items-center gap-2 sm:justify-end" onClick={(e) => e.stopPropagation()}>
          {actions}
        </div>
      )}
    </div>
  );
}

// ---- Week calendar ---------------------------------------------------------------
export function mondayOf(date = new Date()) {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  const day = (d.getDay() + 6) % 7;
  d.setDate(d.getDate() - day);
  return d;
}

export function WeekCalendar({ weekStart, onWeekChange, meetings, onSelect, showTeacher }) {
  const days = [...Array(7)].map((_, i) => new Date(weekStart.getTime() + i * 86400000));
  const today = new Date().toDateString();
  const end = new Date(weekStart.getTime() + 7 * 86400000);
  const label = `${days[0].toLocaleDateString("en-IN", { day: "numeric", month: "short" })} – ${days[6].toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" })}`;
  const byDay = (d) => meetings.filter((m) => new Date(m.startAt).toDateString() === d.toDateString()).sort((a, b) => (a.startAt < b.startAt ? -1 : 1));
  const inWeek = meetings.filter((m) => new Date(m.startAt) >= weekStart && new Date(m.startAt) < end);

  return (
    <div className="rounded-2xl border border-line bg-white">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3 sm:px-5">
        <div className="flex items-center gap-2">
          <button className="rounded-full p-2 text-slate-500 hover:bg-surface hover:text-navy" onClick={() => onWeekChange(new Date(weekStart.getTime() - 7 * 86400000))} aria-label="Previous week">
            <ChevronLeft className="h-5 w-5" />
          </button>
          <p className="min-w-[180px] text-center font-semibold text-navy">{label}</p>
          <button className="rounded-full p-2 text-slate-500 hover:bg-surface hover:text-navy" onClick={() => onWeekChange(new Date(weekStart.getTime() + 7 * 86400000))} aria-label="Next week">
            <ChevronRight className="h-5 w-5" />
          </button>
        </div>
        <div className="flex items-center gap-3">
          <span className="text-sm text-muted">
            {plural(inWeek.filter((m) => m.status !== "cancelled").length, "class", "classes")}
          </span>
          <Button size="sm" variant="outline" onClick={() => onWeekChange(mondayOf())}>
            Today
          </Button>
        </div>
      </div>
      {/* Desktop: 7 columns */}
      <div className="hidden grid-cols-7 lg:grid">
        {days.map((d) => (
          <div key={d.toISOString()} className="min-h-[320px] border-r border-line last:border-r-0">
            <div className={cx("border-b border-line px-3 py-2 text-center", d.toDateString() === today && "bg-brand-soft")}>
              <p className="text-xs font-semibold uppercase text-slate-400">{d.toLocaleDateString("en-IN", { weekday: "short" })}</p>
              <p className={cx("text-lg font-bold", d.toDateString() === today ? "text-[#a77d00]" : "text-navy")}>{d.getDate()}</p>
            </div>
            <div className="space-y-2 p-2">
              {byDay(d).map((m) => (
                <EventChip key={m.id} m={m} onClick={() => onSelect(m)} showTeacher={showTeacher} />
              ))}
            </div>
          </div>
        ))}
      </div>
      {/* Mobile / tablet: agenda */}
      <div className="divide-y divide-line lg:hidden">
        {days.map((d) => {
          const list = byDay(d);
          return (
            <div key={d.toISOString()} className={cx("flex gap-4 px-4 py-3", d.toDateString() === today && "bg-brand-soft/40")}>
              <div className="w-12 shrink-0 text-center">
                <p className="text-xs font-semibold uppercase text-slate-400">{d.toLocaleDateString("en-IN", { weekday: "short" })}</p>
                <p className="text-lg font-bold text-navy">{d.getDate()}</p>
              </div>
              <div className="min-w-0 flex-1 space-y-2">
                {list.length ? list.map((m) => <EventChip key={m.id} m={m} onClick={() => onSelect(m)} showTeacher={showTeacher} />) : <p className="py-2 text-sm text-slate-400">No classes</p>}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function EventChip({ m, onClick, showTeacher }) {
  const js = classState(m);
  const tone =
    m.status === "cancelled" ? "border-rose-200 bg-rose-50 text-rose-700" : js === "ended" || m.status === "completed" ? "border-line bg-surface text-slate-500" : js === "live" || js === "overtime" ? "border-emerald-300 bg-emerald-50 text-emerald-800" : "border-sky-200 bg-sky-50 text-sky-900";
  return (
    <button onClick={onClick} className={cx("block w-full rounded-xl border px-2.5 py-2 text-left text-xs transition hover:shadow-sm", tone)}>
      <span className="block font-semibold">{fmtTime(m.startAt)}</span>
      <span className={cx("block truncate font-medium", m.status === "cancelled" && "line-through")}>{m.title}</span>
      <span className="block truncate opacity-75">{showTeacher ? m.teacherName : m.students?.map((s) => (s.name || "").split(" ")[0]).join(", ")}</span>
    </button>
  );
}

// ---- Create / edit form ------------------------------------------------------------
const DURATIONS = [
  [30, "30 minutes"],
  [45, "45 minutes"],
  [60, "1 hour"],
  [75, "1 h 15 min"],
  [90, "1 h 30 min"],
  [120, "2 hours"],
].map(([value, label]) => ({ value, label }));
const MIN_DURATION = 15;
const MAX_DURATION = 240;
// Duration: the usual lengths, or "Custom" with hours + minutes (e.g. 1 hour 2 minutes)
function DurationField({ value, onChange, disabled }) {
  const v = value === undefined || value === null || value === "" ? 60 : Number(value) || 0;
  const [custom, setCustom] = useState(() => !DURATIONS.some((d) => d.value === v));
  const h = Math.floor(v / 60);
  const m = v % 60;
  const num = (x, max) => Math.min(max, Math.max(0, Math.floor(Number(x?.target ? x.target.value : x) || 0)));
  const bad = v < MIN_DURATION || v > MAX_DURATION;
  return (
    <div className="space-y-2">
      <Select
        value={custom ? "custom" : v}
        onChange={(x) => {
          if (x === "custom") return setCustom(true);
          setCustom(false);
          onChange(Number(x));
        }}
        options={[...DURATIONS, { value: "custom", label: "Custom (hours + minutes)" }]}
        disabled={disabled}
      />
      {custom && (
        <div className="space-y-1">
          <div className="flex items-center gap-2 text-sm text-slate-600">
            <div className="w-20 shrink-0">
              <Input type="number" inputMode="numeric" min={0} max={4} value={h} onChange={(e) => onChange(num(e, 4) * 60 + m)} disabled={disabled} aria-label="Hours" />
            </div>
            <span>hours</span>
            <div className="ml-2 w-20 shrink-0">
              <Input type="number" inputMode="numeric" min={0} max={59} value={m} onChange={(e) => onChange(h * 60 + num(e, 59))} disabled={disabled} aria-label="Minutes" />
            </div>
            <span>minutes</span>
          </div>
          <p className={cx("text-xs", bad ? "text-rose-600" : "text-slate-500")}>
            {bad ? `Choose between ${MIN_DURATION} minutes and ${MAX_DURATION / 60} hours.` : `The class runs for ${fmtDuration(v)}.`}
          </p>
        </div>
      )}
    </div>
  );
}
// ---- Repeat weekly -----------------------------------------------------------------
// Pick the weekdays and an end date; every class between the first date and the end
// date on those days is listed below, where single dates can be removed (or given
// their own title) before saving.
const WEEKDAYS = [
  [1, "Mon"],
  [2, "Tue"],
  [3, "Wed"],
  [4, "Thu"],
  [5, "Fri"],
  [6, "Sat"],
  [0, "Sun"],
];
const MAX_SERIES = 100;
const pad = (n) => String(n).padStart(2, "0");
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** All class start times from the first class to the end date (inclusive) on the chosen weekdays */
export function weeklyDates(firstLocal, days, endDate) {
  if (!firstLocal || !endDate || !days.length) return [];
  const first = new Date(firstLocal);
  if (Number.isNaN(first.getTime())) return [];
  const out = [];
  const d = new Date(first);
  for (let i = 0; i < 400 && ymd(d) <= endDate && out.length < MAX_SERIES; i++) {
    if (days.includes(d.getDay())) out.push(new Date(d));
    d.setDate(d.getDate() + 1); // same local time every day
  }
  return out;
}

function WeeklySchedule({ f, setF, subject }) {
  const startDate = (f.startAt || "").slice(0, 10);
  const all = useMemo(() => weeklyDates(f.startAt, f.days || [], f.endDate), [f.startAt, f.days, f.endDate]);
  const removed = f.removed || [];
  const kept = all.filter((d) => !removed.includes(d.toISOString()));
  const titles = f.titles || {};
  const toggleDay = (n) => setF((p) => ({ ...p, days: (p.days || []).includes(n) ? p.days.filter((x) => x !== n) : [...(p.days || []), n] }));
  const clashes = f.clashes || {};
  let n = 0;
  return (
    <div className="space-y-4 rounded-2xl border border-line bg-surface/50 p-4">
      <div className="grid gap-4 sm:grid-cols-[1fr_auto]">
        <Field label="Repeat on" required>
          <div className="flex flex-wrap gap-1.5">
            {WEEKDAYS.map(([d, l]) => {
              const on = (f.days || []).includes(d);
              return (
                <button key={d} type="button" onClick={() => toggleDay(d)} aria-pressed={on} className={cx("h-9 min-w-[48px] rounded-full border px-3 text-sm font-semibold transition", on ? "border-brand bg-brand text-navy" : "border-line bg-white text-slate-600 hover:border-slate-300")}>
                  {l}
                </button>
              );
            })}
          </div>
        </Field>
        <Field label="End date" required>
          <Input type="date" min={startDate} value={f.endDate || ""} onChange={(e) => setF((p) => ({ ...p, endDate: e.target.value }))} className="sm:w-44" />
        </Field>
      </div>

      {!all.length ? (
        <p className="text-sm text-muted">{!(f.days || []).length ? "Choose the days of the week." : !f.endDate ? "Choose the end date to see the classes." : "No class falls on those days before the end date."}</p>
      ) : (
        <div>
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm font-semibold text-navy">
              Total: {plural(kept.length, "class", "classes")}
              {removed.length > 0 && <span className="font-normal text-muted"> ({removed.length} removed)</span>}
            </p>
            {removed.length > 0 && (
              <button type="button" onClick={() => setF((p) => ({ ...p, removed: [] }))} className="inline-flex items-center gap-1 text-sm font-semibold text-navy hover:underline">
                <RotateCcw className="h-3.5 w-3.5" /> Restore removed
              </button>
            )}
          </div>
          <div className="max-h-72 overflow-auto rounded-xl border border-line bg-white" data-lenis-prevent>
            <table className="w-full min-w-[560px] text-sm">
              <thead className="sticky top-0 bg-surface text-left text-xs font-semibold uppercase tracking-wide text-slate-500">
                <tr>
                  <th className="px-3 py-2">#</th>
                  <th className="px-3 py-2">Date</th>
                  <th className="px-3 py-2">Day</th>
                  <th className="px-3 py-2">Class time</th>
                  <th className="px-3 py-2">Class title</th>
                  <th className="px-3 py-2" />
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {all.map((d) => {
                  const key = d.toISOString();
                  const gone = removed.includes(key);
                  if (!gone) n++;
                  const end = new Date(d.getTime() + (Number(f.durationMin) || 60) * 60000);
                  return (
                    <tr key={key} className={cx(gone && "bg-slate-50 text-slate-400 line-through", !gone && clashes[key] && "bg-rose-50")}>
                      <td className="px-3 py-1.5 text-xs text-slate-400">{gone ? "–" : n}</td>
                      <td className="whitespace-nowrap px-3 py-1.5">{d.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" })}</td>
                      <td className="px-3 py-1.5">{d.toLocaleDateString("en-IN", { weekday: "long" })}</td>
                      <td className="whitespace-nowrap px-3 py-1.5">
                        {fmtTime(d)} – {fmtTime(end)}
                        {!gone && clashes[key] && <span className="block text-xs text-rose-600 no-underline">{clashes[key]}</span>}
                      </td>
                      <td className="px-3 py-1.5">
                        {gone ? (
                          ""
                        ) : (
                          <input
                            value={titles[key] || ""}
                            onChange={(e) => setF((p) => ({ ...p, titles: { ...(p.titles || {}), [key]: e.target.value } }))}
                            placeholder={`${f.title || subject || "Class"} – Class ${n}`}
                            maxLength={120}
                            className="w-full rounded-md border border-transparent bg-transparent px-1.5 py-1 text-sm hover:border-line focus:border-brand focus:outline-none"
                          />
                        )}
                      </td>
                      <td className="px-2 py-1.5 text-right">
                        <button type="button" onClick={() => setF((p) => ({ ...p, removed: gone ? (p.removed || []).filter((x) => x !== key) : [...(p.removed || []), key] }))} title={gone ? "Put back" : "Remove this class"} aria-label={gone ? "Put back" : "Remove this class"} className={cx("rounded-full p-1.5", gone ? "text-navy hover:bg-surface" : "text-slate-400 hover:bg-rose-50 hover:text-rose-600")}>
                          {gone ? <RotateCcw className="h-4 w-4" /> : <Trash2 className="h-4 w-4" />}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <p className="mt-2 text-xs text-muted">Titles are optional – leave one empty and the teacher enters it before starting that class. Remove any date you don't want; dates marked red clash with another class.</p>
        </div>
      )}
    </div>
  );
}

/**
 * mode: "teacher" (students = own students) or "admin" (choose teacher first)
 * students: [{id,name,teacherId,grade}], teachers: [{id,name}]
 */
export function ClassFormDialog({ open, onClose, onSaved, mode, students = [], teachers = [], meeting, defaultStart }) {
  const ui = useUi();
  const editing = !!meeting;
  const [f, setF] = useState({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setF(
      meeting
        ? { title: meeting.titlePending ? "" : meeting.title, subject: meeting.subject, teacherId: meeting.teacherId, studentIds: meeting.studentIds || [], startAt: toLocalInput(meeting.startAt), durationMin: meeting.durationMin, notes: meeting.notes || "", repeat: "none" }
        : { title: "", subject: "", teacherId: teachers.length === 1 ? teachers[0].id : null, studentIds: [], startAt: toLocalInput(defaultStart || nextSlot()), durationMin: 60, notes: "", repeat: "none", days: [], endDate: "", removed: [], titles: {}, clashes: {} }
    );
  }, [open, meeting]); // eslint-disable-line react-hooks/exhaustive-deps

  // Students this teacher teaches – and, once a subject is typed, not those who take it with someone else
  const pool = useMemo(() => students.filter((s) => s.active !== false && (mode === "teacher" || canTeach(s, f.teacherId, f.subject))), [students, f.teacherId, f.subject, mode]);
  const set = (k) => (v) => setF((p) => ({ ...p, [k]: v?.target ? v.target.value : v }));
  const teacherSubjects = teachers.find((t) => t.id === f.teacherId)?.subjects || [];

  const weekly = !editing && f.repeat === "weekly";
  // The classes that will be created (weekly: the reviewed list, minus removed dates)
  const series = useMemo(() => {
    if (!weekly) return [];
    return weeklyDates(f.startAt, f.days || [], f.endDate)
      .map((d) => d.toISOString())
      .filter((k) => !(f.removed || []).includes(k))
      .map((k) => ({ startAt: k, title: (f.titles?.[k] || "").trim() }));
  }, [weekly, f.startAt, f.days, f.endDate, f.removed, f.titles]);
  // Mark the dates that clash with other classes (checked by the server, nothing saved)
  const planKey = weekly && f.subject && f.studentIds?.length && series.length && (mode !== "admin" || f.teacherId) ? JSON.stringify([f.subject, f.studentIds, f.teacherId, f.durationMin, series.map((x) => x.startAt)]) : "";
  useEffect(() => {
    if (!planKey) return;
    const t = setTimeout(() => {
      api
        .post("/meetings/plan", { subject: f.subject, studentIds: f.studentIds, teacherId: mode === "admin" ? f.teacherId : undefined, startAt: series[0].startAt, durationMin: f.durationMin, classes: series })
        .then((r) => setF((p) => ({ ...p, clashes: Object.fromEntries(r.classes.filter((c) => c.clash).map((c) => [c.startAt, c.clash])) })))
        .catch(() => {});
    }, 400);
    return () => clearTimeout(t);
  }, [planKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const save = async (e) => {
    e.preventDefault();
    setError(null);
    if (!f.subject) return setError("Choose the subject");
    if (!f.studentIds?.length) return setError("Choose at least one student");
    if (!(f.durationMin >= MIN_DURATION && f.durationMin <= MAX_DURATION)) return setError(`The class must be between ${MIN_DURATION} minutes and ${MAX_DURATION / 60} hours long`);
    if (weekly && !(f.days || []).length) return setError("Choose the days of the week");
    if (weekly && !f.endDate) return setError("Choose the end date");
    if (weekly && !series.length) return setError("There are no classes to create – check the days and the end date");
    setBusy(true);
    try {
      const body = { title: f.title, subject: f.subject, studentIds: f.studentIds, notes: f.notes };
      if (mode === "admin") body.teacherId = f.teacherId;
      if (editing) {
        if (mode === "admin") Object.assign(body, { startAt: fromLocalInput(f.startAt), durationMin: f.durationMin });
        await api.patch(`/meetings/${meeting.id}`, body);
        ui.toast("Class updated");
      } else {
        const r = await api.post("/meetings", { ...body, startAt: weekly ? series[0].startAt : fromLocalInput(f.startAt), durationMin: f.durationMin, ...(weekly ? { classes: series } : {}) });
        ui.toast(r.ids.length > 1 ? `${r.ids.length} weekly classes scheduled` : "Class scheduled");
      }
      onSaved?.();
      onClose();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const timeLocked = editing && mode === "teacher";
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={editing ? "Edit class" : "Schedule a class"}
      subtitle={`One student, or a group of up to ${MAX_GROUP}. Students are notified when a class is scheduled, moved or cancelled, and reminded ${5} minutes before.`}
      size="lg"
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" form="class-form" loading={busy}>
            {editing ? "Save changes" : weekly ? `Create ${plural(series.length, "class", "classes")}` : "Schedule class"}
          </Button>
        </>
      }
    >
      <form id="class-form" onSubmit={save} className="grid gap-4 sm:grid-cols-2">
        {error && <Notice tone="danger" className="sm:col-span-2">{error}</Notice>}
        {weekly ? (
          <Field label="Series name (optional)" className="sm:col-span-2" hint="Weekly classes don't share one title: each is numbered (e.g. “Mathematics – Class 3”) unless you type a title for it below. The teacher enters the real topic before starting each class.">
            <Input value={f.title || ""} onChange={set("title")} placeholder="e.g. Grade 9 Mathematics" maxLength={120} />
          </Field>
        ) : (
          <Field label="Class title" required className="sm:col-span-2" hint={editing && meeting?.titlePending ? "This class has no title yet – the teacher can also enter it before starting the class." : ""}>
            <Input value={f.title || ""} onChange={set("title")} placeholder="e.g. Algebra – quadratic equations" required={!(editing && meeting?.titlePending)} maxLength={120} />
          </Field>
        )}
        <Field label="Subject" required hint="The class counts towards each student's session for this subject">
          <SubjectSelect value={f.subject} onChange={(v) => setF((p) => ({ ...p, subject: v, studentIds: (p.studentIds || []).filter((id) => mode === "teacher" || canTeach(students.find((x) => x.id === id), p.teacherId, v)) }))} only={mode === "admin" && teacherSubjects.length ? teacherSubjects : undefined} />
        </Field>
        {mode === "admin" ? (
          <Field label="Teacher" required>
            <Select
              value={f.teacherId}
              onChange={(v) => setF((p) => ({ ...p, teacherId: v, studentIds: [] }))}
              options={teachers.map((t) => ({ value: t.id, label: t.name, hint: t.subjects?.join(", ") }))}
              placeholder="Choose a teacher"
            />
          </Field>
        ) : (
          <div className="hidden sm:block" />
        )}
        <Field label={`Students (max ${MAX_GROUP})`} required className="sm:col-span-2" hint={mode === "admin" && !f.teacherId ? "Choose the teacher first" : pool.length === 0 ? "No active students assigned yet" : f.studentIds?.length > 1 ? "Group class" : ""}>
          <Select multiple max={MAX_GROUP} value={f.studentIds || []} onChange={set("studentIds")} options={pool.map((s) => ({ value: s.id, label: s.name, hint: [s.grade, s.board].filter(Boolean).join(" · ") }))} placeholder="Choose students" disabled={mode === "admin" && !f.teacherId} searchable />
        </Field>
        <Field label={weekly ? "First class – date & time" : "Date & time"} required hint={timeLocked ? "To change the time, send a reschedule request" : "The class ends automatically when the duration is over."}>
          <Input type="datetime-local" value={f.startAt || ""} onChange={set("startAt")} required disabled={timeLocked} />
        </Field>
        <Field label="Duration">
          <DurationField value={f.durationMin} onChange={set("durationMin")} disabled={timeLocked} />
        </Field>
        {!editing && (
          <div className="space-y-3 sm:col-span-2">
            <Field label="Repeat">
              <Segmented
                value={f.repeat || "none"}
                onChange={(v) => setF((p) => ({ ...p, repeat: v, days: v === "weekly" && !(p.days || []).length && p.startAt ? [new Date(p.startAt).getDay()] : p.days }))}
                options={[
                  { value: "none", label: "No repeat", icon: CalendarDays },
                  { value: "weekly", label: "Repeat weekly", icon: Repeat },
                ]}
              />
            </Field>
            {weekly && <WeeklySchedule f={f} setF={setF} subject={f.subject} />}
          </div>
        )}
        <Field label="Notes for the class (optional)" className="sm:col-span-2">
          <Textarea rows={3} value={f.notes || ""} onChange={set("notes")} placeholder="What will you cover? Anything to prepare?" maxLength={1000} />
        </Field>
      </form>
    </Dialog>
  );
}

function nextSlot() {
  const d = new Date(Date.now() + 60 * 60000);
  d.setMinutes(0, 0, 0);
  return d;
}

// ---- Teacher: cancel / reschedule request -------------------------------------------
export function RequestDialog({ open, onClose, meeting, onSaved }) {
  const ui = useUi();
  const [type, setType] = useState("reschedule");
  const [reason, setReason] = useState("");
  const [when, setWhen] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (open && meeting) {
      setType("reschedule");
      setReason("");
      setWhen(toLocalInput(new Date(new Date(meeting.startAt).getTime() + 86400000)));
    }
  }, [open, meeting]);
  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    try {
      await api.post("/schedule-requests", { meetingId: meeting.id, type, reason, proposedStartAt: type === "reschedule" ? fromLocalInput(when) : undefined });
      ui.toast("Request sent to the admin");
      onSaved?.();
      onClose();
    } catch (err) {
      ui.error(err);
    } finally {
      setBusy(false);
    }
  };
  if (!meeting) return null;
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Request a change"
      subtitle={`${meeting.title} · ${fmtDay(meeting.startAt)}, ${fmtTime(meeting.startAt)}`}
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            Close
          </Button>
          <Button type="submit" form="req-form" loading={busy}>
            Send request
          </Button>
        </>
      }
    >
      <form id="req-form" onSubmit={submit} className="space-y-4">
        <Notice>The admin reviews every change. Students are notified once it's approved.</Notice>
        <div className="grid grid-cols-2 gap-2">
          {[
            ["reschedule", "Reschedule", "Move to a new time"],
            ["cancel", "Cancel", "This class won't happen"],
          ].map(([v, l, d]) => (
            <button key={v} type="button" onClick={() => setType(v)} className={cx("rounded-2xl border p-4 text-left transition", type === v ? "border-brand bg-brand-soft ring-2 ring-brand/30" : "border-line hover:border-slate-300")}>
              <span className="block font-semibold text-navy">{l}</span>
              <span className="block text-xs text-muted">{d}</span>
            </button>
          ))}
        </div>
        {type === "reschedule" && (
          <Field label="Proposed new date & time" required>
            <Input type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} required />
          </Field>
        )}
        <Field label="Reason" required>
          <Textarea rows={3} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Let the admin know why" required maxLength={500} />
        </Field>
      </form>
    </Dialog>
  );
}

export function ClassDetailDialog({ meeting, onClose, actions }) {
  if (!meeting) return null;
  return (
    <Dialog open={!!meeting} onClose={onClose} title={meeting.title} subtitle={meeting.subject} footer={actions}>
      <div className="space-y-4">
        <div className="flex flex-wrap gap-2">
          <ClassStatus m={meeting} />
          {meeting.isGroup && <Badge tone="violet">Group class</Badge>}
          {meeting.pendingRequest && <Badge tone="amber">Change requested</Badge>}
          {meeting.titlePending && meeting.students && meeting.status !== "cancelled" && <Badge tone="amber">Title needed before the class</Badge>}
        </div>
        <dl className="grid gap-4 sm:grid-cols-2">
          <div>
            <dt className="text-xs font-semibold uppercase tracking-wide text-slate-400">When</dt>
            <dd className="text-[15px] text-ink">
              {fmtDay(meeting.startAt)}, {fmtTime(meeting.startAt)} – {fmtTime(meeting.endAt)}
            </dd>
          </div>
          <div>
            <dt className="text-xs font-semibold uppercase tracking-wide text-slate-400">Teacher</dt>
            <dd className="text-[15px] text-ink">{meeting.teacherName}</dd>
          </div>
          {meeting.seriesCount > 1 && (
            <div className="sm:col-span-2">
              <dt className="text-xs font-semibold uppercase tracking-wide text-slate-400">Repeats</dt>
              <dd className="text-[15px] text-ink">
                Class {meeting.seriesIndex} of {meeting.seriesCount}
                {meeting.repeatLabel ? ` · ${meeting.repeatLabel.split(" · ")[0]}` : ""}
              </dd>
            </div>
          )}
          {meeting.students && (
            <div className="sm:col-span-2">
              <dt className="text-xs font-semibold uppercase tracking-wide text-slate-400">Students</dt>
              <dd className="mt-1 flex flex-wrap gap-1.5">
                {meeting.students.map((s) => (
                  <Badge key={s.id}>{s.name}</Badge>
                ))}
              </dd>
            </div>
          )}
          {meeting.notes && (
            <div className="sm:col-span-2">
              <dt className="text-xs font-semibold uppercase tracking-wide text-slate-400">Notes</dt>
              <dd className="whitespace-pre-line text-[15px] text-ink">{meeting.notes}</dd>
            </div>
          )}
          {meeting.cancelledReason && (
            <div className="sm:col-span-2">
              <dt className="text-xs font-semibold uppercase tracking-wide text-slate-400">Cancellation reason</dt>
              <dd className="text-[15px] text-rose-600">{meeting.cancelledReason}</dd>
            </div>
          )}
          {meeting.students && meeting.status !== "cancelled" && new Date(meeting.startAt).getTime() - OPEN_EARLY_MIN * 60000 <= Date.now() && (
            <div className="sm:col-span-2">
              <dt className="text-xs font-semibold uppercase tracking-wide text-slate-400">Live class attendance</dt>
              <dd className="mt-1">
                <LiveAttendance meeting={meeting} />
              </dd>
            </div>
          )}
        </dl>
      </div>
    </Dialog>
  );
}

// ---- Class title (teacher / admin): before the class, or after it is over -----------------
// The new title also renames the class's recording.
export function ClassTitleDialog({ meeting, onClose, onSaved }) {
  const ui = useUi();
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (meeting) setTitle(meeting.titlePending ? "" : meeting.title);
  }, [meeting]);
  if (!meeting) return null;
  const save = async (e) => {
    e.preventDefault();
    setBusy(true);
    try {
      await api.post(`/meetings/${meeting.id}/title`, { title });
      ui.toast("Class title saved");
      onSaved?.();
      onClose();
    } catch (err) {
      ui.error(err);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={!!meeting}
      onClose={onClose}
      title={meeting.titlePending ? "Enter the class title" : "Edit class title"}
      subtitle={`${meeting.subject ? `${meeting.subject} · ` : ""}${fmtDay(meeting.startAt)}, ${fmtTime(meeting.startAt)}`}
      size="sm"
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" form="title-form" loading={busy} icon={PenLine}>
            Save title
          </Button>
        </>
      }
    >
      <form id="title-form" onSubmit={save} className="space-y-3">
        <Field label="Class title" required hint="What this class covers. The class recording is renamed too.">
          <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Quadratic equations – factorisation" maxLength={120} required autoFocus />
        </Field>
      </form>
    </Dialog>
  );
}
