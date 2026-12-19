const { app, BrowserWindow, dialog, ipcMain, shell } = require("electron");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { root, resolvePython } = require("../scripts/python-env.cjs");

let mainWindow;
let backendProcess;

function startBackend() {
  let python;
  try {
    python = resolvePython();
  } catch (error) {
    console.error(error.message);
    const { dialog } = require("electron");
    dialog.showErrorBox("Python environment missing", error.message);
    app.quit();
    return;
  }
  backendProcess = spawn(python, ["-m", "backend"], {
    cwd: root,
    env: { ...process.env, COMIC_TRANSLATOR_HOST: "127.0.0.1", COMIC_TRANSLATOR_PORT: "43129" },
    stdio: "inherit",
    windowsHide: true
  });
  backendProcess.on("error", (error) => {
    console.error("Could not start the local Python service:", error);
  });
  backendProcess.on("exit", (code) => {
    if (code !== null && code !== 0) console.error("Local Python service exited with code", code);
  });
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 960,
    minHeight: 640,
    backgroundColor: "#111318",
    title: "Comic Translator",
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  mainWindow.loadFile(path.join(__dirname, "..", "src", "index.html"));
  mainWindow.on("closed", () => { mainWindow = null; });
}

ipcMain.handle("comic:choose-export-path", async (event, options = {}) => {
  const owner = BrowserWindow.fromWebContents(event.sender);
  const filters = {
    cbz: [{ name: "Comic Book ZIP", extensions: ["cbz"] }],
    zip: [{ name: "ZIP archive", extensions: ["zip"] }],
    epub: [{ name: "EPUB", extensions: ["epub"] }],
    pdf: [{ name: "PDF", extensions: ["pdf"] }],
    webp: [{ name: "WEBP images in ZIP archive", extensions: ["zip"] }]
  };
  const format = String(options.format || "cbz").toLowerCase();
  const result = await dialog.showSaveDialog(owner, {
    title: "Choose export destination",
    defaultPath: String(options.defaultName || "comic-chapter.cbz"),
    buttonLabel: "Save export here",
    filters: filters[format] || filters.cbz
  });
  return result.canceled ? null : result.filePath;
});

ipcMain.handle("comic:choose-webp-path", async (event, defaultName) => {
  const owner = BrowserWindow.fromWebContents(event.sender);
  const result = await dialog.showSaveDialog(owner, {
    title: "Save single page as WEBP",
    defaultPath: String(defaultName || "page.webp"),
    buttonLabel: "Save WEBP",
    filters: [{ name: "WEBP image", extensions: ["webp"] }]
  });
  return result.canceled ? null : result.filePath;
});

ipcMain.handle("comic:choose-webp-directory", async (event) => {
  const owner = BrowserWindow.fromWebContents(event.sender);
  const result = await dialog.showOpenDialog(owner, {
    title: "Choose folder for chapter WEBP images",
    buttonLabel: "Export WEBP files here",
    properties: ["openDirectory", "createDirectory"]
  });
  return result.canceled || !result.filePaths?.[0] ? null : result.filePaths[0];
});

ipcMain.handle("comic:write-webp-file", async (_event, filePath, bytes) => {
  if (typeof filePath !== "string" || !filePath.trim() || !filePath.toLowerCase().endsWith(".webp")) {
    throw new Error("Invalid WEBP destination.");
  }

  // Electron IPC may deserialize typed arrays differently across packaged
  // Chromium/Electron versions. Normalize all supported binary forms.
  let data;
  if (Buffer.isBuffer(bytes)) data = bytes;
  else if (bytes instanceof ArrayBuffer) data = Buffer.from(bytes);
  else if (ArrayBuffer.isView(bytes)) data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  else if (Array.isArray(bytes)) data = Buffer.from(bytes);
  else if (bytes && bytes.type === "Buffer" && Array.isArray(bytes.data)) data = Buffer.from(bytes.data);
  else throw new Error("WEBP data ကို Windows သို့ ပို့မရပါ။");

  if (data.length < 12 || data.toString("ascii", 0, 4) !== "RIFF" ||
      data.toString("ascii", 8, 12) !== "WEBP") {
    throw new Error("ထုတ်လုပ်ထားတဲ့ image data က WEBP ဖိုင်အစစ် မဟုတ်ပါ။");
  }

  const fs = require("node:fs/promises");
  await fs.writeFile(filePath, data);
  const saved = await fs.stat(filePath);
  if (!saved.isFile() || saved.size !== data.length || saved.size < 12) {
    throw new Error("WEBP ဖိုင်ကို disk ထဲ အပြည့်အဝ မရေးနိုင်ပါ။");
  }
  return { filePath, size: saved.size };
});

ipcMain.handle("comic:write-webp-in-directory", async (_event, directoryPath, fileName, bytes) => {
  if (typeof directoryPath !== "string" || !directoryPath.trim()) throw new Error("Invalid WEBP folder.");
  const safeName = path.basename(String(fileName || ""));
  if (!safeName || safeName !== String(fileName) || !safeName.toLowerCase().endsWith(".webp")) {
    throw new Error("Invalid WEBP filename.");
  }
  let data;
  if (Buffer.isBuffer(bytes)) data = bytes;
  else if (bytes instanceof ArrayBuffer) data = Buffer.from(bytes);
  else if (ArrayBuffer.isView(bytes)) data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  else if (Array.isArray(bytes)) data = Buffer.from(bytes);
  else if (bytes && bytes.type === "Buffer" && Array.isArray(bytes.data)) data = Buffer.from(bytes.data);
  else throw new Error("WEBP data ကို Windows သို့ ပို့မရပါ။");
  if (data.length < 12 || data.toString("ascii", 0, 4) !== "RIFF" || data.toString("ascii", 8, 12) !== "WEBP") {
    throw new Error("ထုတ်လုပ်ထားတဲ့ image data က WEBP ဖိုင်အစစ် မဟုတ်ပါ။");
  }
  const filePath = path.join(directoryPath, safeName);
  const fs = require("node:fs/promises");
  await fs.writeFile(filePath, data);
  const saved = await fs.stat(filePath);
  if (!saved.isFile() || saved.size !== data.length || saved.size < 12) throw new Error("WEBP ဖိုင်ကို disk ထဲ အပြည့်အဝ မရေးနိုင်ပါ။");
  return { filePath, size: saved.size };
});

ipcMain.handle("comic:open-export-directory", async (_event, directoryPath) => {
  if (typeof directoryPath !== "string" || !directoryPath.trim()) return false;
  const error = await shell.openPath(directoryPath);
  if (error) throw new Error(error);
  return true;
});

ipcMain.handle("comic:show-export-in-folder", (event, filePath) => {
  if (typeof filePath !== "string" || !filePath.trim()) return false;
  shell.showItemInFolder(filePath);
  return true;
});

app.whenReady().then(() => {
  startBackend();
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("before-quit", () => {
  if (backendProcess && !backendProcess.killed) backendProcess.kill();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
