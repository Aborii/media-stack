// Apps that another app opens documents in: Euro-Office, opened from
// OpenCloud. Three things set them apart from an app people visit.
//
//   - A document is opened by a form the other app posts into a frame, with a
//     one-time token in it. The usual waiting page reloads itself and would
//     lose the form, so this page answers with one that keeps it and sends it
//     on once the editor is ready (views/opening.ts).
//   - OpenCloud reads the editor's list of file types every 30 seconds, and
//     offers no editor at all when it gets no answer. Waking the editor for
//     that would keep it up for good, so a copy, taken each time the editor
//     starts, answers instead.
//   - Edits stay inside the editor until the document is closed, and typing is
//     too little traffic for Sablier to notice. So while anything is connected
//     to it, this page keeps it awake and refuses to stop or recreate it.
import type { App } from './plan.ts';

export type Editor = {
  opens: string; // the path documents are opened at
  copies: string[]; // what the other app reads from it at any time
};

export const EDITORS: Record<string, Editor> = {
  'euro-office': {
    opens: '/hosting/wopi/*',
    // The second is COLLABORATION_APP_ICON in stacks/opencloud.
    copies: ['/hosting/discovery', '/web-apps/apps/documenteditor/main/resources/img/favicon.ico'],
  },
};

// Where home-proxy reaches this page's helper server (port 8081 here).
export const HELPER = '127.0.0.1:3014';

// What the editor's home name serves, inside its `handle` block: the copies,
// the opening of a document, and the question the opening page keeps asking.
// `proxy` is the line that passes a request on to the editor itself.
export function editorLines(key: string, app: App, proxy: string[]): string[] {
  const e = EDITORS[app.id];
  const tab = (n: number, lines: string[]) => lines.map((l) => '\t'.repeat(n) + l);
  return [
    `@${key}_copy path ${e.copies.join(' ')}`,
    `handle @${key}_copy {`,
    `\trewrite * /copy/${app.id}{path}`,
    `\treverse_proxy ${HELPER}`,
    '}',
    `@${key}_ready path /.idler/ready`,
    `handle @${key}_ready {`,
    `\trewrite * /ready/${app.id}`,
    `\treverse_proxy ${HELPER}`,
    '}',
    `@${key}_open {`,
    '\tmethod POST',
    `\tpath ${e.opens}`,
    '}',
    `handle @${key}_open {`,
    // Asked with a GET, so the form is still unread for whichever comes next.
    `\treverse_proxy ${HELPER} {`,
    '\t\tmethod GET',
    `\t\trewrite /ready/${app.id}`,
    '\t\t@awake status 200',
    '\t\thandle_response @awake {',
    ...tab(3, proxy),
    '\t\t}',
    '\t\t@asleep status 503',
    '\t\thandle_response @asleep {',
    `\t\t\trewrite * /opening/${app.id}`,
    `\t\t\treverse_proxy ${HELPER}`,
    '\t\t}',
    '\t}',
    '}',
  ];
}
