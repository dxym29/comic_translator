const { contextBridge, ipcRenderer } = require("electron");

const API = "http://127.0.0.1:43129";

async function request(path, options = {}) {
  const response = await fetch(API + path, {
    ...options,
    headers: { "Content-Type": "application/json", ...(options.headers || {}) }
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.detail || `Request failed (${response.status})`);
  return body;
}

contextBridge.exposeInMainWorld("comicTranslator", {
  apiBaseUrl: API,
  getHealth: () => request("/health"),
  listProjects: () => request("/api/v1/projects"),
  createProject: (project) => request("/api/v1/projects", {
    method: "POST",
    body: JSON.stringify(project)
  }),
  getProject: (id) => request("/api/v1/projects/" + encodeURIComponent(id)),
  chooseExportPath: (options) => ipcRenderer.invoke("comic:choose-export-path", options),
  chooseWebpPath: (defaultName) => ipcRenderer.invoke("comic:choose-webp-path", defaultName),
  chooseWebpDirectory: () => ipcRenderer.invoke("comic:choose-webp-directory"),
  writeWebpFile: (filePath, bytes) => ipcRenderer.invoke("comic:write-webp-file", filePath, bytes),
  writeWebpInDirectory: (directoryPath, fileName, bytes) => ipcRenderer.invoke("comic:write-webp-in-directory", directoryPath, fileName, bytes),
  showExportInFolder: (filePath) => ipcRenderer.invoke("comic:show-export-in-folder", filePath),
  openExportDirectory: (directoryPath) => ipcRenderer.invoke("comic:open-export-directory", directoryPath)
});
