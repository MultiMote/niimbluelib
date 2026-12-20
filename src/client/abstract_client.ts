import { EventEmitter } from "eventemitter3";
import { Mutex } from "async-mutex";
import {
  NiimbotProtocol,
  ConnectResult,
  NiimbotPacket,
  PacketParser,
  PrinterErrorCode,
  ResponseCommandId,
  SoundSettingsItemType,
  AutoShutdownTime,
} from "../packets";
import { PrinterModelMeta, getPrinterMetaById } from "../printer_models";
import {
  ClientEventMap,
  PacketSentEvent,
  PrinterInfoFetchedEvent,
  HeartbeatEvent,
  HeartbeatFailedEvent,
  PacketReceivedEvent,
  RawPacketReceivedEvent,
  RfidInfoFetchedEvent,
} from "../events";
import { findPrintTask, PrintTaskName } from "../print_tasks";
import { Utils, Validators } from "../utils";
import { CombinedRfidInfo, ConnectionClosedError, HeartbeatData, PrinterInfo, PrintError } from "../packets/dto";

/**
 * Represents the connection result information.
 *
 * @category Client
 */
export type ConnectionInfo = {
  deviceName?: string;
  result: ConnectResult;
};

export const NIIMBOT_CLIENT_DEFAULTS = {
  packetIntervalMs: 10,
  heartbeatIntervalMs: 2_000,
};

export const createPrinterInfo = (): PrinterInfo => {
  return {
    settings: {
      connectionSound: false,
      powerSound: false,
      autoShutdownTime: AutoShutdownTime.ShutdownTime1,
    },
  };
};

/**
 * Abstract class representing a client with common functionality for interacting with a printer.
 * Hardware interface must be defined after extending this class.
 *
 * @category Client
 */
export abstract class NiimbotAbstractClient extends EventEmitter<ClientEventMap> {
  public readonly protocol: NiimbotProtocol;
  protected printerInfo: PrinterInfo = createPrinterInfo();
  protected rfidInfo: CombinedRfidInfo = {};
  protected heartbeatData: HeartbeatData = {};
  private heartbeatTimer?: NodeJS.Timeout;
  private heartbeatFails: number = 0;
  private heartbeatIntervalMs: number = NIIMBOT_CLIENT_DEFAULTS.heartbeatIntervalMs;
  private heartbeatAutoStart: boolean = true;
  private heartbeatMaxFails: number = 5;
  private skipNextHeartbeatRfidCheck = false;
  protected mutex: Mutex = new Mutex();
  protected debug: boolean = false;
  private packetBuf: Uint8Array = new Uint8Array();
  private fetchRfidOnPrintEnd: boolean = true;

  /**
   * Packets that arrived when no {@link waitForPacket} was listening
   * (spontaneous pushes, replies that outlived their wait's timeout).
   */
  private pendingPackets: NiimbotPacket[] = [];
  private static readonly pendingPacketsCapacity = 32;

  /**
   * Currently active {@link waitForPacket} listeners. They are interrupted with
   * {@link ConnectionClosedError} when the connection is closed
   * (via {@link disconnect} or unexpected transport loss).
   */
  private packetWaitListeners: Array<(error: ConnectionClosedError) => void> = [];

  /** @see https://github.com/MultiMote/niimblue/issues/5 */
  protected packetIntervalMs: number = NIIMBOT_CLIENT_DEFAULTS.packetIntervalMs;

  constructor() {
    super();
    this.protocol = new NiimbotProtocol(this);

    this.on("connect", () => {
      if (this.heartbeatAutoStart) {
        this.startHeartbeat();
      }
    });

    this.on("disconnect", () => {
      this.stopHeartbeat();
      this.packetBuf = new Uint8Array();
      this.pendingPackets = [];
      this.interruptPacketWaitListeners();
      this.printerInfo = createPrinterInfo();
      this.rfidInfo = {};
      this.heartbeatData = {};
    });

    this.on("printend", () => {
      if (this.fetchRfidOnPrintEnd) {
        void this.fetchRfidInfo();
      }
    });
  }

  public setHeartbeatAutoStart(value: boolean) {
    this.heartbeatAutoStart = value;
  }

  public getHeartbeatAutoStart(): boolean {
    return this.heartbeatAutoStart;
  }

  /**
   * Connect to printer port.
   **/
  public abstract connect(): Promise<ConnectionInfo>;

  /**
   * Disconnect from printer port.
   **/
  public abstract disconnect(): Promise<void>;

  /**
   * Check if the client is connected.
   */
  public abstract isConnected(): boolean;

  /**
   * Remember a parsed packet so a later {@link waitForPacket} can pick it up.
   */
  private pushPendingPacket(packet: NiimbotPacket) {
    this.pendingPackets.push(packet);

    if (this.pendingPackets.length > NiimbotAbstractClient.pendingPacketsCapacity) {
      this.pendingPackets.shift();
    }
  }

  /** Take the newest recorded packet matching one of {@link ids} (or any packet when empty). */
  private takePendingPacket(ids: ResponseCommandId[]): NiimbotPacket | undefined {
    for (let i = this.pendingPackets.length - 1; i >= 0; i--) {
      const packet = this.pendingPackets[i];

      if (ids.length === 0 || ids.includes(packet.command as ResponseCommandId)) {
        this.pendingPackets.splice(i, 1);
        return packet;
      }
    }

    return undefined;
  }

  /** Remove a recorded packet consumed by a wait via listeners. */
  private removePendingPacket(packet: NiimbotPacket) {
    const index = this.pendingPackets.indexOf(packet);

    if (index >= 0) {
      this.pendingPackets.splice(index, 1);
    }
  }

  /** Drop buffered packets matching predicate. */
  private discardPendingPackets(predicate: (packet: NiimbotPacket) => boolean) {
    this.pendingPackets = this.pendingPackets.filter((packet) => !predicate(packet));
  }

  /**
   * Interrupt all active packet waits with {@link ConnectionClosedError}.
   * Called when the connection is closed (by {@link disconnect} or transport loss).
   */
  private interruptPacketWaitListeners() {
    const listeners = this.packetWaitListeners;
    this.packetWaitListeners = [];

    listeners.forEach((listener) => listener(new ConnectionClosedError()));
  }

  /**
   * Send packet and wait for response for {@link timeoutMs} milliseconds.
   *
   * If {@link NiimbotPacket.validResponseIds() validResponseIds} is defined, it will wait for packet with this command id.
   *
   * @throws {@link PrintError} when {@link ResponseCommandId.In_PrintError} or {@link ResponseCommandId.In_NotSupported} received.
   * @throws {@link ConnectionClosedError} when the connection is closed while waiting for the response (e.g. disconnect called).
   *
   * @returns {NiimbotPacket} Packet object.
   */
  public async sendPacketWaitResponse(packet: NiimbotPacket, timeoutMs: number = 1000): Promise<NiimbotPacket> {
    return this.mutex.runExclusive(async () => {
      if (packet.oneWay) {
        await this.sendPacket(packet, true);
        return new NiimbotPacket(ResponseCommandId.In_Invalid, []);
      }

      const responseIds = packet.validResponseIds;

      // Buffered replies belong to earlier requests; drop stale matches.
      this.discardPendingPackets((p) => {
        const cmd = p.command as ResponseCommandId;
        return (
          responseIds.length === 0 ||
          responseIds.includes(cmd) ||
          cmd === ResponseCommandId.In_PrintError ||
          cmd === ResponseCommandId.In_NotSupported
        );
      });

      // Listen before sending; only replies received from now on belong to this request.
      const waitPromise = this.waitForPacketInternal(responseIds, true, timeoutMs, false);
      waitPromise.catch(() => {}); // avoid unhandled rejection if sendPacket fails
      await this.sendPacket(packet, true);
      return await waitPromise;
    });
  }

  /**
   * Send wait for response for {@link timeoutMs} milliseconds.
   *
   * If {@link ids} is set, it will wait for packet with this command ids.
   *
   * @throws {@link PrintError} when {@link ResponseCommandId.In_PrintError} or {@link ResponseCommandId.In_NotSupported} received and {@link catchErrorPackets} is true.
   * @throws {@link ConnectionClosedError} when the connection is closed while waiting for the packet.
   *
   * @returns {NiimbotPacket} Packet object.
   */
  public async waitForPacket(
    ids: ResponseCommandId[] = [],
    catchErrorPackets: boolean = true,
    timeoutMs: number = 1000,
  ): Promise<NiimbotPacket> {
    return await this.waitForPacketInternal(ids, catchErrorPackets, timeoutMs, true);
  }

  private waitForPacketInternal(
    ids: ResponseCommandId[],
    catchErrorPackets: boolean,
    timeoutMs: number,
    allowPending: boolean,
  ): Promise<NiimbotPacket> {
    const errorIds = new Set([ResponseCommandId.In_PrintError, ResponseCommandId.In_NotSupported]);

    /** Convert error packets to exceptions and complete the wait. */
    const accept = (pkt: NiimbotPacket, resolve: (p: NiimbotPacket) => void, reject: (e: Error) => void) => {
      const cmd = pkt.command as ResponseCommandId;

      if (cmd === ResponseCommandId.In_PrintError) {
        Validators.arrayLengthEquals(pkt.data, 1);
        const errorName = PrinterErrorCode[pkt.data[0]] ?? "unknown";
        reject(new PrintError(`Print error ${pkt.data[0]}: ${errorName}`, pkt.data[0]));
      } else if (cmd === ResponseCommandId.In_NotSupported) {
        reject(new PrintError("Feature not supported", 0));
      } else {
        resolve(pkt);
      }
    };

    const matches = (pkt: NiimbotPacket): boolean => {
      const cmd = pkt.command as ResponseCommandId;
      return ids.length === 0 || ids.includes(cmd) || (catchErrorPackets && errorIds.has(cmd));
    };

    // Only explicit waits recover buffered packets (e.g. replies to oneWay requests).
    if (allowPending && ids.length > 0) {
      const buffered = this.takePendingPacket(ids);

      if (buffered !== undefined) {
        return new Promise<NiimbotPacket>((resolve, reject) => accept(buffered, resolve, reject));
      }
    }

    return new Promise((resolve, reject) => {
      let timeout: NodeJS.Timeout | undefined = undefined;
      let closeListener: ((error: ConnectionClosedError) => void) | undefined = undefined;

      const finish = (handler: () => void) => {
        clearTimeout(timeout);
        this.off("packetreceived", listener);
        this.packetWaitListeners = this.packetWaitListeners.filter((l) => l !== closeListener);
        handler();
      };

      const listener = (evt: PacketReceivedEvent) => {
        if (!matches(evt.packet)) {
          return;
        }

        finish(() => {
          this.removePendingPacket(evt.packet);
          accept(evt.packet, resolve, reject);
        });
      };

      timeout = setTimeout(() => {
        finish(() => reject(new Error(`Timeout waiting response (waited for ${Utils.bufToHex(ids, ", ")})`)));
      }, timeoutMs ?? 1000);

      closeListener = (error: ConnectionClosedError) => {
        finish(() => reject(error));
      };

      this.on("packetreceived", listener);
      this.packetWaitListeners.push(closeListener);
    });
  }

  /**
   * Convert raw bytes to packet objects and fire events. Defragmentation included.
   * @param data Bytes to process.
   */
  protected processRawPacket(data: DataView | Uint8Array) {
    if (data.byteLength === 0) {
      return;
    }

    if (data instanceof DataView) {
      data = new Uint8Array(data.buffer);
    }

    this.packetBuf = Utils.u8ArrayAppend(this.packetBuf, data);

    if (this.packetBuf.length > 1 && !Utils.hasSubarrayAtPos(this.packetBuf, NiimbotPacket.HEAD, 0)) {
      console.warn("Dropping invalid buffer", Utils.bufToHex(this.packetBuf));
      this.packetBuf = new Uint8Array();
    }

    try {
      const packets: NiimbotPacket[] = PacketParser.parsePacketBundle(this.packetBuf);

      if (packets.length > 0) {
        this.emit("rawpacketreceived", new RawPacketReceivedEvent(this.packetBuf));

        packets.forEach((p) => {
          this.pushPendingPacket(p);
          this.emit("packetreceived", new PacketReceivedEvent(p));
        });

        this.packetBuf = new Uint8Array();
      }
    } catch (_e) {
      if (this.debug) {
        console.info(`Incomplete packet, ignoring:${Utils.bufToHex(this.packetBuf)}`, _e);
      }
    }
  }

  /**
   * Send raw bytes to the printer port.
   *
   * @param data Bytes to send.
   * @param force Ignore mutex lock. It used internally and you should avoid using it.
   */
  public abstract sendRaw(data: Uint8Array, force?: boolean): Promise<void>;

  public async sendPacket(packet: NiimbotPacket, force?: boolean) {
    await this.sendRaw(packet.toBytes(), force);
    this.emit("packetsent", new PacketSentEvent(packet));
  }

  /**
   * Send "connect" packet and fetch the protocol version.
   **/
  protected async connectNegotiate(): Promise<void> {
    const result = await this.protocol.connectNegotiate();
    this.printerInfo.connectResult = result.connectResult;
    this.printerInfo.protocolVersion = result.protocolVersion;
    this.printerInfo.supportColor = result.supportColor;
  }

  /**
   * Fetch printer information and store it
   */
  public async fetchPrinterInfo(): Promise<PrinterInfo> {
    const safeGet = <T>(promise: Promise<T>, msg: string) =>
      promise.catch((e) => {
        console.warn(`Unable to get ${msg} (${e})`);
        return undefined;
      });

    this.printerInfo.modelId = await this.protocol.getPrinterModel();
    this.printerInfo.serial = await safeGet(this.protocol.getPrinterSerialNumber(), "serial number");
    this.printerInfo.mac = await safeGet(this.protocol.getPrinterBluetoothMacAddress(), "bluetooth address");
    this.printerInfo.batteryPercents = await safeGet(this.protocol.getBatteryChargeLevel(), "charge level");

    this.printerInfo.settings.autoShutdownTime =
      (await safeGet(this.protocol.getAutoShutDownTime(), "auto shutdown time")) ?? AutoShutdownTime.ShutdownTime1;

    this.printerInfo.settings.connectionSound =
      (await safeGet(this.protocol.isSoundEnabled(SoundSettingsItemType.BluetoothConnectionSound), "sound value")) ??
      false;

    this.printerInfo.settings.powerSound =
      (await safeGet(this.protocol.isSoundEnabled(SoundSettingsItemType.PowerSound), "sound value")) ?? false;

    try {
      const i = await this.protocol.heartbeatPrinterInfo();
      this.printerInfo.printheadWidth = i.printheadWidth;
      this.printerInfo.hardwareVersion = i.hardwareVersion;
      this.printerInfo.softwareVersion = i.softwareVersion;
      this.printerInfo.resolutionClass = i.resolutionClass;
    } catch (e) {
      console.warn(`Unable to get printhead width and some other info (${e})`);
      this.printerInfo.hardwareVersion = await safeGet(this.protocol.getHardwareVersion(), "hardware version");
      this.printerInfo.softwareVersion = await safeGet(this.protocol.getSoftwareVersion(), "software version");
    }

    if (this.printerInfo.protocolVersion !== undefined && this.printerInfo.protocolVersion >= 4) {
      this.printerInfo.capabilities = await safeGet(this.protocol.gePrinterCapabilities(), "printer capabilities");
    }

    this.emit("printerinfofetched", new PrinterInfoFetchedEvent(this.printerInfo));
    return this.printerInfo;
  }

  /**
   * Fetch label and ribbon RFID information and store it. Do not throws exceptions.
   */
  public async fetchRfidInfo(): Promise<CombinedRfidInfo> {
    const info: CombinedRfidInfo = {};

    try {
      info.labelRfidInfo = await this.protocol.rfidInfo();
    } catch (e) {
      console.warn("Unable to fetch RFID info", e);
    }

    try {
      info.paperInfo = await this.protocol.getPaperInfo();
    } catch (e) {
      // ignore
    }

    try {
      info.ribbonRfidInfo = await this.protocol.rfidInfo2();
    } catch (e) {
      // ignore
    }

    this.rfidInfo = info;

    this.emit("rfidinfofetched", new RfidInfoFetchedEvent(info));
    return info;
  }

  /**
   * Calls {@link connectNegotiate} (exceptions are not ignored) then calls {@link fetchPrinterInfo} and {@link fetchRfidInfo} (exceptions ignored)
   * @param cleanup cleanup/disconnect function, called when initialNegotiate fails
   */
  protected async negotiateAndGetPrinterInfo(cleanup?: () => void) {
    try {
      await this.connectNegotiate();
    } catch (e) {
      if (cleanup) cleanup();
      throw new Error(`Unable to perform initial negotiate: ${e}`);
    }

    try {
      await this.fetchPrinterInfo();
    } catch (e) {
      if (cleanup) cleanup();
      throw new Error(`Unable to fetch printer info: ${e}`);
    }

    await this.fetchRfidInfo();

    this.skipNextHeartbeatRfidCheck = true;
  }

  /**
   * Fetch heartbeat information and store it. Emits `heartbeat`/`heartbeatfailed` event.  Do not throws exceptions.
   */
  public async fetchHeartbeatData(): Promise<HeartbeatData | undefined> {
    try {
      const data = await this.protocol.heartbeat();
      this.heartbeatFails = 0;
      this.heartbeatReceived(data);
      this.emit("heartbeat", new HeartbeatEvent(data));
      this.heartbeatData = data;
      return data;
    } catch (e) {
      if (e instanceof ConnectionClosedError) {
        // The connection was closed on purpose, this is not a heartbeat failure
        return undefined;
      }

      console.error(e);
      this.heartbeatFails++;
      this.emit("heartbeatfailed", new HeartbeatFailedEvent(this.heartbeatFails));

      if (this.heartbeatFails > 0 && this.heartbeatFails >= this.heartbeatMaxFails) {
        await this.disconnect();
      }
    }

    return undefined;
  }

  public async setSoundEnabled(soundType: SoundSettingsItemType, value: boolean) {
    await this.protocol.setSoundEnabled(soundType, value);

    if (soundType === SoundSettingsItemType.BluetoothConnectionSound) {
      this.printerInfo.settings.connectionSound = value;
    }

    if (soundType === SoundSettingsItemType.PowerSound) {
      this.printerInfo.settings.powerSound = value;
    }

    this.emit("printerinfofetched", new PrinterInfoFetchedEvent(this.printerInfo));
  }

  public async setAutoShutdownTime(value: AutoShutdownTime) {
    await this.protocol.setAutoShutDownTime(value);
    this.printerInfo.settings.autoShutdownTime = value;
    this.emit("printerinfofetched", new PrinterInfoFetchedEvent(this.printerInfo));
  }

  /**
   * Get the stored information about the printer. Call {@link fetchPrinterInfo} to update.
   */
  public getPrinterInfo(): PrinterInfo {
    return this.printerInfo;
  }

  /**
   * Get the stored information about RFID tags. Call {@link fetchRfidInfo} to update.
   */
  public getRfidInfo(): CombinedRfidInfo {
    return this.rfidInfo;
  }

  /**
   * Get the stored heartbeat information about RFID tags. Call {@link fetchHeartbeatData} to update.
   */
  public getHeartbeatData(): HeartbeatData {
    return this.heartbeatData;
  }

  /**
   * Set interval for {@link startHeartbeat}.
   *
   * @param intervalMs Heartbeat interval, default is 1000ms
   */
  public setHeartbeatInterval(intervalMs: number): void {
    this.heartbeatIntervalMs = intervalMs;
  }

  public getHeartbeatInterval(): number {
    return this.heartbeatIntervalMs;
  }

  /**
   * Starts the heartbeat timer, "heartbeat" is emitted after packet received.
   *
   * If you need to change interval, call {@link setHeartbeatInterval} before.
   */
  public startHeartbeat(): void {
    this.heartbeatFails = 0;
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => void this.fetchHeartbeatData(), this.heartbeatIntervalMs);
  }

  private heartbeatReceived(data: HeartbeatData) {
    if (data.batteryPercents) {
      this.printerInfo.batteryPercents = data.batteryPercents;
    }

    if (this.skipNextHeartbeatRfidCheck) {
      this.skipNextHeartbeatRfidCheck = false;
    } else {
      const paperRfidChanged = this.heartbeatData?.paperRfidSuccess !== data?.paperRfidSuccess;
      const ribbonRfidChanged = this.heartbeatData?.ribbonRfidSuccess !== data?.ribbonRfidSuccess;
      const lidChanged = this.heartbeatData?.lidClosed !== data?.lidClosed;

      if (lidChanged || paperRfidChanged || ribbonRfidChanged) {
        void this.fetchRfidInfo();
      }
    }
  }

  /**
   * Stops the heartbeat by clearing the interval timer.
   */
  public stopHeartbeat(): void {
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = undefined;
  }

  /**
   * Wait for all running packet exchanges ({@link sendPacketWaitResponse}) to finish,
   * so the transport can be closed safely. Waits at most {@link timeoutMs} milliseconds.
   */
  protected async waitPacketExchangesFinish(timeoutMs: number = 1000): Promise<void> {
    const start = Date.now();

    while (this.mutex.isLocked() && Date.now() - start < timeoutMs) {
      await Utils.sleep(1);
    }
  }

  /**
   * Checks if the heartbeat timer has been started.
   */
  public isHeartbeatStarted(): boolean {
    return this.heartbeatTimer === undefined;
  }

  /**
   * Get printer capabilities based on the printer model. Model library is hardcoded.
   **/
  public getModelMetadata(): PrinterModelMeta | undefined {
    if (this.printerInfo.modelId === undefined) {
      return undefined;
    }
    return getPrinterMetaById(this.printerInfo.modelId);
  }

  /**
   * Determine print task version if any.
   **/
  public getPrintTaskType(): PrintTaskName | undefined {
    const meta = this.getModelMetadata();

    if (meta === undefined) {
      return undefined;
    }

    return findPrintTask(meta.model, this.getPrinterInfo().protocolVersion);
  }

  /**
   * Set the interval between packets in milliseconds.
   */
  public setPacketInterval(milliseconds: number) {
    this.packetIntervalMs = milliseconds;
  }

  public getPacketInterval(): number {
    return this.packetIntervalMs;
  }

  /**
   * Enable some debug information logging.
   */
  public setDebug(value: boolean) {
    this.debug = value;
  }

  public getDebug(): boolean {
    return this.debug;
  }

  /**
   * Set max failed heartbeat attempts to disconnect. Use 0 to disable.
   */
  public setHeartbeatMaxFails(value: number) {
    this.heartbeatMaxFails = value;
  }

  public getHeartbeatMaxFails(): number {
    return this.heartbeatMaxFails;
  }

  public isFetchRfidOnPrintEnd(): boolean {
    return this.fetchRfidOnPrintEnd;
  }

  public setFetchRfidOnPrintEnd(value: boolean) {
    this.fetchRfidOnPrintEnd = value;
  }

  public abstract getType(): string;

  public static isAvailable(): boolean {
    return false;
  }
}
