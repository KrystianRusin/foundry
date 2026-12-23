import { useCallback, useEffect, useState } from "react";
import type { Event } from "../src/domain.ts";
import type { Overview } from "../src/server.ts";

export const fileTypes = ["image/png", "image/jpeg", "image/webp", "video/mp4", "video/quicktime", "video/webm"];

export async function upload(file: File): Promise<string> {
  return (await request<{ id: string }>("attachments", { method: "POST", body: file, headers: { "content-type": file.type } })).id;
}

export function call<T>(path: string, body?: unknown): Promise<T> {
  return request(path, body === undefined ? undefined : { method: "POST", body: JSON.stringify(body) });
}

async function request<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch(`/api/${path}`, options);
  if (!response.ok) {
    const { error } = await response.json().catch(() => ({ error: `The server replied ${response.status}` }));
    throw new Error(error);
  }
  return response.json();
}

export function useOverview() {
  const [overview, setOverview] = useState<Overview | null>(null);
  const [offline, setOffline] = useState(false);
  const refresh = useCallback(async () => {
    try {
      setOverview(await call<Overview>("overview"));
      setOffline(false);
    } catch {
      setOffline(true);
    }
  }, []);
  useEffect(() => {
    void refresh();
    const timer = setInterval(refresh, 1500);
    return () => clearInterval(timer);
  }, [refresh]);
  return { overview, offline, refresh };
}

export function useEvents(runId: string | null): Event[] {
  const [events, setEvents] = useState<Event[]>([]);
  useEffect(() => {
    setEvents([]);
    if (!runId) return;
    let incoming: Event[] = [];
    let frame = 0;
    const source = new EventSource(`/api/runs/${encodeURIComponent(runId)}/events`);
    source.onmessage = ({ data }) => {
      incoming.push(JSON.parse(data));
      frame ||= requestAnimationFrame(() => {
        const batch = incoming;
        incoming = [];
        frame = 0;
        setEvents((known) => {
          const last = known.at(-1)?.id ?? 0;
          return [...known, ...batch.filter((event) => event.id > last)];
        });
      });
    };
    return () => {
      cancelAnimationFrame(frame);
      source.close();
    };
  }, [runId]);
  return events;
}

export function useNow(running: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);
  return now;
}
