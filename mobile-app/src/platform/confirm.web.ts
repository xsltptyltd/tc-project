// React Native's Alert does nothing in a browser: the browser's own dialog instead.
export async function confirm(title: string, message: string, _action: string): Promise<boolean> {
  return window.confirm(`${title}\n\n${message}`);
}
