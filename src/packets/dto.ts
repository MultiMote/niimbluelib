import {
  AutoShutdownTime,
  ConnectResult,
  LabelType,
  ResolutionClass,
  SoundSettingsItemType,
  SoundSettingsType,
} from "./enumerations";

/**
 * @category Packets
 */
export class ConnectionClosedError extends Error {
  constructor(message: string = "Connection is closed") {
    super(message);
    this.name = "ConnectionClosedError";
  }
}

/**
 * @category Packets
 */
export class PrintError extends Error {
  public readonly reasonId: number;

  constructor(message: string, reasonId: number) {
    super(message);
    this.reasonId = reasonId;
  }
}

/**
 * Interface representing printer information.
 *
 * @category Client
 */
export interface PrinterInfo {
  connectResult?: ConnectResult;
  protocolVersion?: number;
  modelId?: number;
  serial?: string;
  mac?: string;
  batteryPercents?: number;
  printheadWidth?: number;
  supportColor?: boolean;
  softwareVersion?: string;
  hardwareVersion?: string;
  resolutionClass?: ResolutionClass;
  /** For protocol v4+ */
  capabilities?: PrinterCapabilities;
  settings: PrinterSettings;
}

/**
 * Interface representing printer information.
 *
 * @category Client
 */
export interface ConnectNegotiateResult {
  connectResult: ConnectResult;
  protocolVersion: number;
  supportColor: boolean;
}

/**
 * @category Packets
 */
export interface PrintStatus {
  /** 0 – n */
  page: number;
  /** 0 – 100 */
  pagePrintProgress: number;
  /** 0 – 100 */
  pageFeedProgress: number;

  error: number;
}

/**
 * @category Packets
 */
export interface RfidInfo {
  tagPresent: boolean;
  uuid: string;
  uuid2?: string;
  barCode: string;
  serialNumber: string;
  /**
   * Usage limit rather than the label count: e.g. a 95-label B1 Pro roll reports 114 here and 95 in {@link capacity}.
   */
  allPaper: number;
  usedPaper: number;
  consumablesType: LabelType;
  /** Actual label count of the roll */
  capacity?: number;
}

/**
 * Available fields depend on model.
 *
 * @category Packets
 **/
export interface HeartbeatData {
  paperInserted?: boolean;
  paperRfidSuccess?: boolean;
  lidClosed?: boolean;
  batteryPercents?: number;

  temp?: number;
  ribbonInserted?: boolean;
  ribbonRfidSuccess?: boolean;

  wifiRssi?: number;
  lightingErrorCode?: number;
  voltageState?: number;
  firmwareUpgradeStatus?: number;
  cutterStatus?: number;
  wifiUpgradeStatus?: number;
  bluetoothUpgradeStatus?: number;
  faultEventFrames?: number;
}

/**
 * @category Packets
 */
export interface HeartbeatPrinterInfoData {
  softwareVersion: string;
  hardwareVersion: string;
  printheadWidth: number;
  resolutionClass: ResolutionClass;
  printheadAlignment: number;
  supportsRFID: boolean;
  supportsWriteRFID: boolean;
}

/**
 * @category Packets
 */
export interface SoundSettings {
  category: SoundSettingsType;
  item: SoundSettingsItemType;
  value: boolean;
}

/**
 * @category Packets
 */
export interface PrinterStatusData {
  supportColor: boolean;
  protocolVersion: number;
  versionMajor?: number;
  versionMinor?: number;
  cacheRows?: number;
  /** Rows per data block (B1 Pro: 150, matches the number of 0xD3 packets sent during print) */
  blockRows?: number;
}

/**
 * @category Client
 */
export type CombinedRfidInfo = {
  labelRfidInfo?: RfidInfo;
  paperInfo?: PaperInfo;
  ribbonRfidInfo?: RfidInfo;
};

/**
 * @category Packets
 */
export interface PaperInfo {
  valid: boolean;
  gapHeightPixel?: number;
  totalHeightPixel?: number;
  paperType?: LabelType;
  gapHeight?: number;
  totalHeight?: number;
  paperWidthPixel?: number;
  paperWidth?: number;
  paperHeightPixel?: number;
  paperHeight?: number;
  direction?: number;
  tailLengthPixel?: number;
  tailLength?: number;
}

export type ValueRange = {
  max: number;
  min: number;
};

export interface PrinterCapabilities {
  language?: number[];
  printMode?: number[];
  uhfRfid?: number[];
  /** 200 (not 203) or 300 */
  printheadDpi?: number;
  rfidSupport?: number[];
  batteryRange?: ValueRange;
  densityRange?: ValueRange;
  speedRange?: ValueRange;
  supportedLabelTypes?: number[];
  printheadWidth?: number;
  maxPrintHeight?: number;
  labelHeightAndGap?: number;
  printheadPosition?: number;
  volumeSupport?: number[];
  hostStyle?: number[];
  printProtocol?: number[];
  autoShutdownRange?: ValueRange;
  cutterSupport?: number[];
  cutterDepthRange?: ValueRange;
  printControl?: number[];
  pauseTimeSupport?: number[];
  paperDetection?: number;
  realTimeClock?: number[];
  keyFunctions?: Array<{ key: number; functions: number[] }>;
  unknown19?: number;
  printColor?: number[];
  speedQualityMode?: number[];
  tubeCalibration?: number[];
  partialRetransmitSupport?: number[];
  maxCompressLines?: number;
  tubeSupport?: number[];
  sixteenGrayMaxBuffer?: number;
  localTemplateSupport?: number[];
  imageCompressSupport?: number[];
  maxImageCompressBytes?: number;
  localTemplateMaxTimeCount?: number;
}

export interface PrinterSettings {
  powerSound: boolean;
  connectionSound: boolean;
  autoShutdownTime: AutoShutdownTime;
}
