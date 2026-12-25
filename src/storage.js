// Where the app keeps its data. The demo (opened with ?demo) lives in this tab's session storage,
// so it never reads or changes the real data on the device and is gone when the tab is closed.
export const isDemo = new URLSearchParams(globalThis.location?.search).has('demo');

export const storage = () => (isDemo ? sessionStorage : localStorage);
