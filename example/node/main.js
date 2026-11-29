import {
  NiimbotNodeBleClient,
  NiimbotNodeSerialClient,
  ImageEncoder,
  PageColorType,
  Utils,
  RequestCommandId,
  ResponseCommandId,
} from "@mmote/niimbluelib";

/**
 * Label size
 */
const LABEL_WIDTH_MM = 30;
const LABEL_HEIGHT_MM = 15;
const DPMM = 8; // 203 dpi

const PRINT_DIRECTION = "top";
const PRINT_TASK = "B1";

/**
 * Draws a rectangle with diagonal lines, pixel by pixel.
 * ImageEncoder.encode() accepts any ImageSource, so no canvas lib is needed.
 *
 * @implements {import("@mmote/niimbluelib").ImageSource}
 */
class TestImageSource {
  constructor(width, height) {
    this.width = width;
    this.height = height;
    /** @type {Set<string>} */
    this.data = new Set();

    /** @type {(x: number, y: number) => void} */
    const put = (x, y) => {
      if (x >= 0 && x < width && y >= 0 && y < height) {
        this.data.add(`${x}:${y}`);
      }
    };

    // border
    for (let x = 0; x < width; x++) {
      put(x, 0);
      put(x, height - 1);
    }
    for (let y = 0; y < height; y++) {
      put(0, y);
      put(width - 1, y);
    }

    // diagonals
    const drawLine = (x1, y1, x2, y2) => {
      const steps = Math.max(Math.abs(x2 - x1), Math.abs(y2 - y1));
      for (let i = 0; i <= steps; i++) {
        put(Math.round(x1 + ((x2 - x1) * i) / steps), Math.round(y1 + ((y2 - y1) * i) / steps));
      }
    };

    drawLine(0, 0, width - 1, height - 1);
    drawLine(width - 1, 0, 0, height - 1);
  }

  /** @returns {number} 0xRRGGBB color of a pixel */
  getPixelColor(x, y, _printDirection) {
    return this.data.has(`${x}:${y}`) ? 0x000000 : 0xffffff;
  }
}

const logger = (text) => {
  console.log(text);
};

const connect = async () => {
  const transport = process.argv[2];
  const address = process.argv[3];

  if (!transport || !address) {
    console.log(`Usage: node main.js <ble|serial> <address|port>`);
    process.exit(1);
  }

  let client;

  if (transport === "ble") {
    client = new NiimbotNodeBleClient();
    client.setAddress(address);
  } else if (transport === "serial") {
    client = new NiimbotNodeSerialClient();
    client.setPort(address);
  } else {
    throw new Error(`Unknown transport: ${transport}`);
  }

  client.on("packetsent", (e) => {
    logger(`>> ${Utils.bufToHex(e.packet.toBytes())} (${RequestCommandId[e.packet.command]})`);
  });

  client.on("packetreceived", (e) => {
    logger(`<< ${Utils.bufToHex(e.packet.toBytes())} (${ResponseCommandId[e.packet.command]})`);
  });

  client.on("printprogress", (e) => {
    logger(`Page ${e.page}/${e.pagesTotal}, Page print ${e.pagePrintProgress}%, Page feed ${e.pageFeedProgress}%`);
  });

  logger("connecting...");
  await client.connect();
  logger("connected");
  logger(`Printer model: ${client.getModelMetadata()?.model ?? "unknown"}`);

  return client;
};

export { TestImageSource };

const print = async (client) => {
  const imageSource = new TestImageSource(LABEL_WIDTH_MM * DPMM, LABEL_HEIGHT_MM * DPMM);

  const encoded = ImageEncoder.encode(imageSource, PageColorType.SingleColor, PRINT_DIRECTION);

  const printTask = client.protocol.newPrintTask(PRINT_TASK, {
    totalPages: 1,
    pageColor: PageColorType.SingleColor,
    density: 3,
  });

  try {
    await printTask.printInit();
    await printTask.printPage(encoded, 1);
    await printTask.waitForPageFinished();
    await printTask.waitForFinished();
  } finally {
    await printTask.printEnd();
  }
};

const main = async () => {
  const client = await connect();

  try {
    await print(client);
    await Utils.sleep(500); // fixme: wait for async rfid request finishes
  } finally {
    await client.disconnect();
  }
};

await main();
