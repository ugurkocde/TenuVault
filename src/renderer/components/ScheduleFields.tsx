import { uiSource, useUiText } from "@desktop/lib/i18n"
import { useState } from "react"
import { ChevronDown, Plus, X } from "lucide-react"
import { Button } from "~/components/ui/button"
import { Label } from "~/components/ui/label"
import type { ScheduleInput } from "../../shared/ipc"
import { VALID_TIME } from "../../shared/schedule-slots"
import { editScheduleTimes, INTERVAL_HOURS, MONDAY_FIRST, scheduleTimeZones, toggleScheduleWeekday } from "../lib/schedule-draft"
import { weekdayName } from "../lib/schedules"
import { PlanBadge } from "./UpgradeNote"

const frequencies = [
  ["interval", uiSource("settings.everyFewHours")],
  ["daily", uiSource("settings.daily")],
  ["weekly", uiSource("settings.weekly")],
  ["monthly", uiSource("settings.monthly")],
] as const

const field = "h-10 w-full min-w-0 rounded-full border border-gray-300 bg-white px-3 text-sm text-gray-900"
const focus = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gray-500 focus-visible:ring-offset-2"

interface ScheduleFieldsProps {
  id: string
  draft: ScheduleInput
  onChange: (changes: Partial<ScheduleInput>) => void
  community?: boolean
  planMessage?: string
  allowBlackout?: boolean
  maxTimes?: number
  attempted?: boolean
}

export function ScheduleFields({ id, draft, onChange, community, planMessage, allowBlackout, maxTimes = 4, attempted }: ScheduleFieldsProps) {
  const ui = useUiText()
  const [disclosed, setDisclosed] = useState<boolean | null>(null)
  const [zoneFilter, setZoneFilter] = useState("")
  const optionsOpen = disclosed ?? Boolean(draft.timeZone || draft.blackout)
  const computerZone = Intl.DateTimeFormat().resolvedOptions().timeZone
  const options = planMessage ? frequencies.filter(([value]) => value === "weekly" || value === draft.frequency) : frequencies
  const active = options.findIndex(([value]) => value === draft.frequency)
  const times = draft.times ?? [draft.time]
  const selectedDays = draft.weekdays ?? [draft.weekday ?? 0]
  const blackout = allowBlackout ? draft.blackout : undefined
  const badge = community && <PlanBadge feature="dailySchedule" />

  return (
    <div className="@container space-y-3">
      <div className="space-y-2">
        <p id={`${id}-frequency-label`} className="flex items-center gap-2 text-sm font-medium">
          {ui("settings.frequency")} {planMessage && <span className="text-xs font-normal text-gray-500">{planMessage}</span>}
        </p>
        <div id={`${id}-frequency`} role="radiogroup" aria-labelledby={`${id}-frequency-label`}
          className="rounded-full border border-gray-200 bg-white p-1">
          <div className="relative grid" style={{ gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }}>
            <span aria-hidden="true" className="pointer-events-none absolute inset-y-0 left-0 rounded-full bg-gray-900 transition-transform duration-300 ease-out motion-reduce:transition-none"
              style={{ width: `${100 / options.length}%`, transform: `translateX(${active * 100}%)` }} />
            {options.map(([value, label], index) => (
              <button key={value} type="button" role="radio" aria-checked={value === draft.frequency}
                id={`${id}-frequency-${value}`} tabIndex={value === draft.frequency ? 0 : -1}
                className={`relative flex min-w-0 items-center justify-center gap-1 rounded-full px-1 py-1.5 text-center text-xs font-medium leading-tight transition-colors duration-200 motion-reduce:transition-none @sm:text-sm ${focus} ${value === draft.frequency ? "text-white" : "text-gray-700 hover:text-gray-900"}`}
                onClick={() => onChange({ frequency: value })}
                onKeyDown={(event) => {
                  const direction = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key]
                  if (direction === undefined) return
                  event.preventDefault()
                  const [next] = options[(index + direction + options.length) % options.length]!
                  onChange({ frequency: next })
                  event.currentTarget.ownerDocument.getElementById(`${id}-frequency-${next}`)?.focus()
                }}>
                <span className="min-w-0 wrap-anywhere">{ui(label)}</span>
                {value !== "weekly" && community && <PlanBadge feature="dailySchedule" className="px-1.5 py-0 leading-none" />}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="grid items-start gap-3 lg:@lg:grid-cols-2">
        {draft.frequency === "interval" ? <>
          <div className="space-y-1.5">
            <Label htmlFor={`${id}-interval`}>{ui("common.every")}</Label>
            <select id={`${id}-interval`} className={field} value={draft.intervalHours ?? 1}
              onChange={event => onChange({ intervalHours: INTERVAL_HOURS.find(hours => hours === Number(event.target.value)) })}>
              {INTERVAL_HOURS.map(hours => <option key={hours} value={hours}>{ui("common.countHours", { count: hours })}</option>)}
            </select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={`${id}-time`}>{ui("settings.startingAt")}</Label>
            <input id={`${id}-time`} type="time" value={draft.time} className={field} aria-invalid={attempted && !VALID_TIME.test(draft.time) || undefined}
              onChange={event => onChange(editScheduleTimes(draft, 0, event.target.value))} />
          </div>
        </> : <>
          <div className="space-y-1.5">
            <Label htmlFor={`${id}-time`}>{ui("common.times")}</Label>
            {times.map((time, index) => (
              <div key={index} className="flex items-center gap-1">
                <input id={index === 0 ? `${id}-time` : `${id}-time-${index + 1}`} type="time" value={time} className={field}
                  aria-label={index ? ui("settings.timeIndex", { index: index + 1 }) : undefined} aria-invalid={attempted && !VALID_TIME.test(time) || undefined}
                  onChange={event => onChange(editScheduleTimes(draft, index, event.target.value))} />
                {index === 0 ? <span className="size-10 shrink-0" aria-hidden="true" /> : <Button type="button" variant="ghost" size="icon"
                  aria-label={time ? ui("settings.removeTime", { time }) : ui("settings.removeTimeIndex", { index: index + 1 })} onClick={() => onChange(editScheduleTimes(draft, index))}>
                  <X className="size-4" aria-hidden="true" />
                </Button>}
              </div>
            ))}
            {times.length < maxTimes && <Button type="button" variant="ghost" size="sm" className="gap-1" onClick={() => {
              const next = ["14:00", "08:00", "20:00", "02:00"].find(time => !times.includes(time))!
              onChange(editScheduleTimes(draft, times.length, next))
            }}><Plus className="size-4" aria-hidden="true" /> {ui("settings.addTime")} {badge}</Button>}
          </div>
          {draft.frequency === "weekly" && <div className="space-y-1.5" role="group" aria-labelledby={`${id}-weekdays-label`}>
            <p id={`${id}-weekdays-label`} className="flex items-center gap-2 text-sm font-medium">{ui("settings.days")} {badge && <span className="flex items-center gap-1 text-xs font-normal text-gray-500">{ui("settings.multipleDays")} {badge}</span>}</p>
            <div className="flex flex-wrap gap-1">
              {MONDAY_FIRST.map(day => {
                const selected = selectedDays.includes(day)
                return <button key={day} type="button" aria-pressed={selected} aria-label={weekdayName(day)}
                  className={`rounded-full border px-2 py-1.5 text-xs font-medium ${focus} ${selected ? "border-gray-900 bg-gray-900 text-white" : "border-gray-300 bg-white text-gray-700"}`}
                  onClick={() => onChange(toggleScheduleWeekday(draft, day))}>{weekdayName(day, "short")}</button>
              })}
            </div>
          </div>}
          {draft.frequency === "monthly" && <div className="space-y-1.5">
            <Label htmlFor={`${id}-month-day`}>{ui("settings.dayOfMonth")}</Label>
            <select id={`${id}-month-day`} value={draft.monthDay ?? 1} className={field} onChange={event => onChange({ monthDay: Number(event.target.value) })}>
              {Array.from({ length: 28 }, (_, index) => <option key={index + 1} value={index + 1}>{index + 1}</option>)}
              <option value={-1}>{ui("settings.lastDay")}</option>
            </select>
          </div>}
        </>}
      </div>

      <div className="border-t border-gray-100 pt-2">
        <Button type="button" variant="ghost" size="sm" aria-expanded={optionsOpen} aria-controls={`${id}-options`}
          className="gap-2" onClick={() => setDisclosed(!optionsOpen)}>
          <ChevronDown aria-hidden="true" className={`size-4 ${optionsOpen ? "rotate-180" : ""}`} /> {ui("settings.moreOptions")} {badge}
        </Button>
        <div id={`${id}-options`} hidden={!optionsOpen} className="space-y-3 pt-2">
          <div className="space-y-1.5">
            <Label htmlFor={`${id}-zone`} className="flex items-center gap-2">{ui("settings.timeZone")} {badge}</Label>
            <input type="search" aria-label={ui("settings.filterTimeZones")} placeholder={ui("settings.filterTimeZones")} value={zoneFilter}
              className={field} onChange={event => setZoneFilter(event.target.value)} />
            <select id={`${id}-zone`} className={field} value={draft.timeZone ?? ""} onChange={event => onChange({ timeZone: event.target.value || undefined })}>
              <option value="">{ui("settings.thisComputerComputerZone", { computerZone })}</option>
              {optionsOpen && scheduleTimeZones(draft.timeZone, zoneFilter).map(zone => <option key={zone}>{zone}</option>)}
            </select>
          </div>
          {allowBlackout && <div className="space-y-2">
            <label className="flex items-center gap-2 text-sm font-medium">
              <input id={`${id}-blackout`} type="checkbox" className="size-4" checked={!!blackout}
                onChange={event => onChange({ blackout: event.target.checked ? { start: "23:00", end: "06:00" } : undefined })} />
              {ui("settings.pauseAutomaticBackupsBetween")} {badge}
            </label>
            {blackout && <div className="grid gap-2 lg:@lg:grid-cols-2">
              {(["start", "end"] as const).map(boundary => <div key={boundary} className="space-y-1.5">
                <Label htmlFor={`${id}-blackout-${boundary}`}>{boundary === "start" ? ui("settings.start") : ui("settings.end")}</Label>
                <input id={`${id}-blackout-${boundary}`} type="time" value={blackout[boundary]} className={field}
                  aria-invalid={attempted && (!VALID_TIME.test(blackout[boundary]) || blackout.start === blackout.end) || undefined}
                  onChange={event => onChange({ blackout: { ...blackout, [boundary]: event.target.value } })} />
              </div>)}
            </div>}
            {blackout && <p className="text-xs text-gray-500">{ui("settings.backupsThatFallDueIn")}</p>}
          </div>}
        </div>
      </div>
    </div>
  )
}
