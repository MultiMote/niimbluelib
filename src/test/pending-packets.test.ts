/* eslint-disable @typescript-eslint/no-floating-promises */
import { test, describe } from "node:test";
import { strictEqual } from "node:assert";
import { NiimbotAbstractClient } from "..";
import { ConnectResult, NiimbotPacket, PacketGenerator, RequestCommandId, ResponseCommandId } from "../packets";
import { ConnectionInfo } from "../client";

const statusPacket = (page: number, progress: number): Uint8Array =>
  new NiimbotPacket(ResponseCommandId.In_PrintStatus, [page >> 8, page & 0xff, progress, 0, 0x0c, 0x1b, 0, 0, 0, 0, 0])
    .toBytes();

/** Client with manually driven transport. */
class ManualClient extends NiimbotAbstractClient {
  private connected = false;
  public onSend?: (data: Uint8Array) => void;

  public override async connect(): Promise<ConnectionInfo> {
    this.connected = true;
    return { result: ConnectResult.Connected };
  }

  public override async disconnect(): Promise<void> {
    this.connected = false;
  }

  public override isConnected(): boolean {
    return this.connected;
  }

  public override async sendRaw(data: Uint8Array): Promise<void> {
    this.onSend?.(data);
  }

  public override getType(): string {
    return "manual";
  }

  public feed(bytes: Uint8Array) {
    this.processRawPacket(bytes);
  }
}

describe("Pending packet buffer", () => {
  test("does not consume a stale buffered response for a new request", async () => {
    const client = new ManualClient();
    await client.connect();

    // Stale response from an earlier request.
    client.feed(statusPacket(1, 100));

    const request = PacketGenerator.printStatus();
    let sent = 0;
    client.onSend = () => {
      sent++;
      // Response to this request.
      setImmediate(() => client.feed(statusPacket(0, 42)));
    };

    const response = await client.sendPacketWaitResponse(request, 500);
    strictEqual(sent, 1);
    strictEqual(ResponseCommandId[response.command], "In_PrintStatus");
    strictEqual(response.data[1], 0);
    strictEqual(response.data[2], 42);
  });

  test("receives a response that arrives before the send completes", async () => {
    const client = new ManualClient();
    await client.connect();

    client.onSend = () => {
      // Synchronous response during sendRaw.
      client.feed(statusPacket(0, 42));
    };

    const response = await client.sendPacketWaitResponse(PacketGenerator.printStatus(), 500);
    strictEqual(ResponseCommandId[response.command], "In_PrintStatus");
    strictEqual(response.data[1], 0);
    strictEqual(response.data[2], 42);
  });

  test("explicit waitForPacket still recovers a response to a oneWay packet", async () => {
    const client = new ManualClient();
    await client.connect();

    const request = PacketGenerator.printStatus();
    request.oneWay = true;
    const responseBytes = statusPacket(0, 42);

    // Response arrives before waitForPacket.
    client.onSend = () => client.feed(responseBytes);

    await client.sendPacketWaitResponse(request, 500);
    const response = await client.waitForPacket([ResponseCommandId.In_PrintStatus], true, 500);

    strictEqual(response.data[2], 42);
  });

  test("status polling does not complete from a stale buffered page=1 status", async () => {
    const client = new ManualClient();
    await client.connect();

    // Stale status from a previous print.
    client.feed(statusPacket(1, 100));

    let polls = 0;
    client.onSend = () => {
      polls++;
      // Complete on the third poll.
      const page = polls >= 3 ? 1 : 0;
      setImmediate(() => client.feed(statusPacket(page, page === 1 ? 100 : 50)));
    };

    await client.protocol.waitUntilPrintFinishedByStatusPoll(1, 10);
    strictEqual(polls, 3);
    await client.disconnect();
  });

  test("oneWay packets do not wait for a response", async () => {
    const client = new ManualClient();
    await client.connect();

    const request = new NiimbotPacket(RequestCommandId.PrintStatus, [1]);
    request.oneWay = true;

    const response = await client.sendPacketWaitResponse(request, 500);
    strictEqual(ResponseCommandId[response.command], "In_Invalid");
  });
});
