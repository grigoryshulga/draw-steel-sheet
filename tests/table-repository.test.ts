import { afterEach, describe, expect, it, vi } from "vitest";
import { createClient, REALTIME_SUBSCRIBE_STATES } from "@supabase/supabase-js";
import {
  createHttpTableRepository,
  createSupabaseTableRepository,
} from "../src/lib/tables/repository";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("table transport", () => {
  it("sends the same revisioned operation unchanged through HTTP", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json(null));
    const repository = createHttpTableRepository(fetcher);
    const command = {
      type: "delete",
      payload: {},
      operationId: "once",
      expectedRevision: 4,
    };
    expect(await repository.command("room", command)).toBeNull();
    expect(fetcher.mock.calls[0][0]).toBe("/api/table-command");
    expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body))).toEqual({
      tableId: "room",
      command,
    });
  });

  it("maps cloud conflicts and revoked access without acknowledging a write", async () => {
    const fetcher = vi.fn<typeof fetch>();
    const client = createClient("https://tables.example.test", "test-key", {
      global: { fetch: fetcher },
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    });
    const repository = createSupabaseTableRepository(client);
    fetcher.mockResolvedValueOnce(
      Response.json(
        { code: "PT409", message: "Конфликт версии стола" },
        { status: 409 },
      ),
    );
    await expect(
      repository.command("room", {
        type: "rename",
        payload: { name: "New" },
        operationId: "once",
        expectedRevision: 4,
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body))).toMatchObject({
      p_table_id: "room",
      p_command: { operationId: "once", expectedRevision: 4 },
    });
    fetcher.mockResolvedValueOnce(
      Response.json(
        { code: "PT404", message: "Стол не найден" },
        { status: 404 },
      ),
    );
    await expect(repository.read("room")).rejects.toMatchObject({
      code: "PT404",
    });
  });

  it("subscribes to the actual signal column and removes the channel on cleanup", () => {
    const client = createClient("https://tables.example.test", "test-key", {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    });
    const channel = client.channel("test");
    const on = vi.spyOn(channel, "on");
    vi.spyOn(channel, "subscribe").mockReturnValue(channel);
    vi.spyOn(client, "channel").mockReturnValue(channel);
    const remove = vi.spyOn(client, "removeChannel").mockResolvedValue("ok");
    const unsubscribe = createSupabaseTableRepository(client).subscribe(
      "room",
      vi.fn(),
    );
    expect(on).toHaveBeenCalledWith(
      "postgres_changes",
      {
        event: "*",
        schema: "public",
        table: "table_signals",
        filter: "id=eq.room",
      },
      expect.any(Function),
    );
    unsubscribe();
    expect(remove).toHaveBeenCalledWith(channel);
  });

  it("falls back to fast polling only while Realtime is unavailable", () => {
    vi.useFakeTimers();
    const browser = new EventTarget();
    const client = createClient("https://tables.example.test", "test-key", {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    });
    const channel = client.channel("test");
    const subscribe = vi.spyOn(channel, "subscribe").mockReturnValue(channel);
    const openChannel = vi.spyOn(client, "channel").mockReturnValue(channel);
    vi.spyOn(client, "removeChannel").mockResolvedValue("ok");
    vi.stubGlobal("window", browser);
    const onChange = vi.fn();
    const onStatus = vi.fn();
    const unsubscribe = createSupabaseTableRepository(client).subscribe("room", onChange, onStatus);
    const status = subscribe.mock.calls[0][0]!;
    const { SUBSCRIBED, CHANNEL_ERROR, TIMED_OUT, CLOSED } = REALTIME_SUBSCRIBE_STATES;

    expect(openChannel).toHaveBeenCalledWith(expect.any(String), {
      config: { postgres_changes_options: { wait: true } },
    });
    vi.advanceTimersByTime(2500);
    expect(onChange).toHaveBeenCalledTimes(1);

    status(SUBSCRIBED);
    expect(onStatus).toHaveBeenLastCalledWith(true);
    expect(onChange).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(59_999);
    expect(onChange).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1);
    expect(onChange).toHaveBeenCalledTimes(3);

    status(CHANNEL_ERROR);
    status(TIMED_OUT);
    expect(onStatus).toHaveBeenLastCalledWith(false);
    vi.advanceTimersByTime(5000);
    expect(onChange).toHaveBeenCalledTimes(5);

    status(SUBSCRIBED);
    expect(onStatus).toHaveBeenLastCalledWith(true);
    vi.advanceTimersByTime(5000);
    expect(onChange).toHaveBeenCalledTimes(6);
    browser.dispatchEvent(new Event("online"));
    expect(onChange).toHaveBeenCalledTimes(7);

    unsubscribe();
    status(CLOSED);
    vi.advanceTimersByTime(60_000);
    browser.dispatchEvent(new Event("online"));
    expect(onChange).toHaveBeenCalledTimes(7);
    expect(onStatus.mock.calls).toEqual([[true], [false], [false], [true]]);
  });
});
