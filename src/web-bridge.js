/* Browser bridge for the hosted web app. Electron keeps using preload.cjs. */
(() => {
  if (window.comicTranslator) return;
  const API = window.location.origin;
  async function request(path, options = {}) {
    const response = await fetch(API + path, {
      ...options,
      headers: {
        ...(options.body instanceof FormData ? {} : { "Content-Type": "application/json" }),
        ...(options.headers || {})
      }
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.detail || `Request failed (${response.status})`);
    return body;
  }
  window.comicTranslator = {
    isWeb: true,
    apiBaseUrl: API,
    getHealth: () => request("/health"),
    listProjects: () => request("/api/v1/projects"),
    createProject: project => request("/api/v1/projects", {
      method: "POST", body: JSON.stringify(project)
    }),
    getProject: id => request("/api/v1/projects/" + encodeURIComponent(id)),
    chooseExportPath: async () => "",
    showExportInFolder: () => false
  };
})();
