"use client";

import {
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  type TooltipContentProps,
  XAxis,
  YAxis,
} from "recharts";
import { formatClock } from "../lib/format";
import { Card } from "./Card";

export interface Series {
  key: string;
  label: string;
  /** A CSS colour, normally a categorical slot: "var(--series-1)". */
  color: string;
}

type Row = { at: number } & Record<string, number | null>;

/** A short stroke of the series colour: the key used in the legend and the tooltip. */
function LineKey(props: { color: string }) {
  return (
    <span
      aria-hidden
      className="inline-block h-0.5 w-3 rounded-full"
      style={{ background: props.color }}
    />
  );
}

/**
 * One line chart over time, as every chart on the page is drawn: one y axis, 2 px lines, no
 * dots, recessive grid, a legend of line keys, a crosshair tooltip listing every series at the
 * hovered time, and a table of the latest values (so nothing needs hovering to be read).
 */
export function TimeChart(props: {
  title: string;
  aside?: string;
  rows: Row[];
  series: Series[];
  format: (value: number) => string;
}) {
  const { rows, series, format } = props;

  const tooltip = ({ active, payload, label }: TooltipContentProps) => {
    if (active !== true || payload.length === 0) return null;
    return (
      <div className="rounded-md border border-line bg-surface px-3 py-2 text-xs shadow-sm">
        <div className="mb-1 text-ink-2">{formatClock(Number(label))}</div>
        {series.map((s) => {
          const value = payload.find((item) => item.dataKey === s.key)?.value;
          return (
            <div key={s.key} className="flex items-center gap-2">
              <LineKey color={s.color} />
              <span className="font-semibold">
                {typeof value === "number" ? format(value) : "—"}
              </span>
              <span className="text-ink-2">{s.label}</span>
            </div>
          );
        })}
      </div>
    );
  };

  const latest = rows.slice(-10).reverse();

  return (
    <Card title={props.title} aside={props.aside}>
      <div className="mb-2 flex flex-wrap gap-4 text-xs text-ink-2">
        {series.map((s) => (
          <span key={s.key} className="inline-flex items-center gap-1.5">
            <LineKey color={s.color} />
            {s.label}
          </span>
        ))}
      </div>
      <div className="h-56">
        <ResponsiveContainer width="100%" height="100%">
          <LineChart data={rows} margin={{ top: 4, right: 8, bottom: 0, left: 0 }}>
            <CartesianGrid vertical={false} stroke="var(--grid)" />
            <XAxis
              dataKey="at"
              type="number"
              scale="time"
              domain={["dataMin", "dataMax"]}
              tickFormatter={formatClock}
              tick={{ fill: "var(--ink-2)", fontSize: 11 }}
              stroke="var(--axis)"
              minTickGap={40}
            />
            <YAxis
              tickFormatter={format}
              tick={{ fill: "var(--ink-2)", fontSize: 11 }}
              stroke="var(--axis)"
              width={76}
              allowDecimals={false}
            />
            <Tooltip
              content={tooltip}
              cursor={{ stroke: "var(--axis)", strokeWidth: 1 }}
              isAnimationActive={false}
            />
            {series.map((s) => (
              <Line
                key={s.key}
                dataKey={s.key}
                name={s.label}
                stroke={s.color}
                strokeWidth={2}
                dot={false}
                activeDot={{ r: 4, stroke: "var(--surface)", strokeWidth: 2 }}
                isAnimationActive={false}
                connectNulls={false}
              />
            ))}
          </LineChart>
        </ResponsiveContainer>
      </div>
      <details className="mt-2 text-xs">
        <summary className="cursor-pointer text-ink-2">Table (latest 10)</summary>
        <table className="mt-2 w-full tabular-nums">
          <thead className="text-ink-2">
            <tr>
              <th className="text-left font-normal">Time</th>
              {series.map((s) => (
                <th key={s.key} className="text-right font-normal">
                  {s.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {latest.map((row) => (
              <tr key={row.at}>
                <td>{formatClock(row.at)}</td>
                {series.map((s) => {
                  const value = row[s.key];
                  return (
                    <td key={s.key} className="text-right">
                      {typeof value === "number" ? format(value) : "—"}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </Card>
  );
}
