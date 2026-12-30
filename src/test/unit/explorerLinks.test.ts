import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import fetch from "node-fetch";
import FiveServer from "five-server";
import { resolveBaseURL } from "../../baseURL";

// yandeu/five-server#174: clicking a folder in the explorer sent the browser to "http://subfolder/file"
// instead of "http://localhost:5500/subfolder/file".
//
// An href starting with "//" is protocol-relative, so the browser reads the first path segment as the host.
// five-server <= 0.6.1 built listing links with the platform path.normalize, which on Windows turns
// "//subfolder/file.html" into "\\subfolder\file.html\" and the link into "//subfolder/file.html/".
// It also left a "//" in breadcrumb links when a baseURL such as "/proxy/5500/" (AUTO on web) is set.

type ExplorerModule = typeof import("five-server/lib/middleware/explorer");

const ORIGIN = "http://localhost:5500";
const fiveServerDir = path.dirname(require.resolve("five-server/package.json"));
const explorerFile = require.resolve("five-server/lib/middleware/explorer");
const template = path.join(fiveServerDir, "public/serve-explorer/explorer.html");
const stylesheet = path.join(fiveServerDir, "public/serve-explorer/style.css");

/** Load a fresh copy of the explorer middleware, optionally with Windows path.normalize and path.sep. */
const loadExplorer = (simulateWindows: boolean): ExplorerModule => {
  // eslint-disable-next-line @typescript-eslint/naming-convention
  const Module = require("module");
  const originalRequire = Module.prototype.require;
  const windowsPath = { ...path, normalize: path.win32.normalize, sep: "\\" };

  delete require.cache[explorerFile];
  if (simulateWindows) {
    Module.prototype.require = function (this: { filename: string }, id: string) {
      if (id === "path" && this.filename === explorerFile) return windowsPath;
      return originalRequire.apply(this, arguments);
    };
  }
  try {
    return require(explorerFile);
  } finally {
    Module.prototype.require = originalRequire;
    // keep the require cache clean so five-server itself still uses the real path module
    delete require.cache[explorerFile];
  }
};

interface ListingOptions {
  dirPath: string;
  files: string[];
  baseURL: string;
  directory: string;
  showUp: boolean;
}

const renderListing = (mod: ExplorerModule, o: ListingOptions): Promise<string> =>
  new Promise((resolve, reject) => {
    const res = { setHeader: () => undefined, end: (body: string) => resolve(body) };
    const next = (err?: Error) => reject(err || new Error("explorer called next()"));
    mod.default.html(
      {},
      res,
      [...o.files],
      next,
      o.directory,
      o.baseURL,
      o.showUp,
      true,
      o.dirPath,
      "tiles",
      template,
      stylesheet,
    );
  });

const matchAll = (str: string, regex: RegExp): string[] => {
  const result: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = regex.exec(str)) !== null) result.push(m[1]);
  return result;
};

/** all hrefs of a page, without the external footer link */
const getHrefs = (html: string) =>
  matchAll(html, /<a href="([^"]*)"/g).filter((href) => !href.startsWith("https://github.com"));

/** hrefs of the file list */
const getFileListHrefs = (html: string) => matchAll(html, /<li><a href="([^"]*)"/g);

/** hrefs of the breadcrumb inside <h1> */
const getBreadcrumbHrefs = (html: string) => {
  const h1 = /<h1>([\s\S]*?)<\/h1>/.exec(html);
  return h1 ? matchAll(h1[1], /<a href="([^"]*)"/g) : [];
};

/** links must not be protocol-relative, must stay on the origin and must not contain "//" in the path */
const assertSameOrigin = (hrefs: string[], pageUrl: string, origin: string) => {
  for (const href of hrefs) {
    assert.ok(!href.startsWith("//"), `"${href}" is protocol-relative (opens "${new URL(href, pageUrl).href}")`);
    const url = new URL(href, pageUrl);
    assert.strictEqual(url.origin, origin, `"${href}" leaves the server (opens "${url.href}")`);
    assert.ok(!url.pathname.includes("//"), `"${href}" contains "//" in its path`);
  }
};

// <root>/            (no index.html, so "/" shows the explorer)
//   subfolder/
//     file.html
//     notes.md
//     nested/
//       page.html
//   my folder/
//     hello world.html
const createFixture = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "five-server-vscode-174-"));
  const html = (title: string) => `<!DOCTYPE html><html><head><title>${title}</title></head><body></body></html>`;
  fs.mkdirSync(path.join(root, "subfolder", "nested"), { recursive: true });
  fs.mkdirSync(path.join(root, "my folder"));
  fs.writeFileSync(path.join(root, "subfolder", "file.html"), html("file"));
  fs.writeFileSync(path.join(root, "subfolder", "notes.md"), "# notes");
  fs.writeFileSync(path.join(root, "subfolder", "nested", "page.html"), html("page"));
  fs.writeFileSync(path.join(root, "my folder", "hello world.html"), html("hello world"));
  return root;
};

describe("explorer links stay on the server (yandeu/five-server#174)", () => {
  let root: string;

  before(() => {
    root = createFixture();
  });

  after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  for (const simulateWindows of [false, true]) {
    describe(simulateWindows ? "with Windows path semantics" : `with ${process.platform} path semantics`, () => {
      let mod: ExplorerModule;

      before(() => {
        mod = loadExplorer(simulateWindows);
      });

      it("links the folders of the root listing", async () => {
        const html = await renderListing(mod, {
          dirPath: root,
          files: ["my folder", "subfolder"],
          baseURL: "/",
          directory: "/",
          showUp: false,
        });
        assert.deepStrictEqual(getFileListHrefs(html), ["/my%20folder/", "/subfolder/"]);
        assertSameOrigin(getHrefs(html), `${ORIGIN}/`, ORIGIN);
      });

      it("links the files of a subfolder", async () => {
        const html = await renderListing(mod, {
          dirPath: path.join(root, "subfolder"),
          files: ["file.html", "nested", "notes.md"],
          baseURL: "/",
          directory: "/subfolder/",
          showUp: true,
        });
        assert.deepStrictEqual(getFileListHrefs(html), [
          "/",
          "/subfolder/nested/",
          "/subfolder/file.html",
          "/subfolder/notes.md.preview",
        ]);
        assertSameOrigin(getHrefs(html), `${ORIGIN}/subfolder/`, ORIGIN);
      });

      it("links the files of a nested subfolder", async () => {
        const html = await renderListing(mod, {
          dirPath: path.join(root, "subfolder", "nested"),
          files: ["page.html"],
          baseURL: "/",
          directory: "/subfolder/nested/",
          showUp: true,
        });
        assert.deepStrictEqual(getFileListHrefs(html), ["/subfolder/", "/subfolder/nested/page.html"]);
        assert.deepStrictEqual(getBreadcrumbHrefs(html), ["/", "/subfolder", "/subfolder/nested"]);
        assertSameOrigin(getHrefs(html), `${ORIGIN}/subfolder/nested/`, ORIGIN);
      });

      it("links the files of a folder with a space in its name", async () => {
        const html = await renderListing(mod, {
          dirPath: path.join(root, "my folder"),
          files: ["hello world.html"],
          baseURL: "/",
          directory: "/my folder/",
          showUp: true,
        });
        assert.deepStrictEqual(getFileListHrefs(html), ["/", "/my%20folder/hello%20world.html"]);
        assertSameOrigin(getHrefs(html), `${ORIGIN}/my%20folder/`, ORIGIN);
      });

      it('links a nested subfolder with baseURL "AUTO" on web (/proxy/5500/)', async () => {
        const baseURL = resolveBaseURL("AUTO", "web", 5500) as string;
        const html = await renderListing(mod, {
          dirPath: path.join(root, "subfolder", "nested"),
          files: ["page.html"],
          baseURL,
          directory: "/subfolder/nested/",
          showUp: true,
        });
        assert.deepStrictEqual(getFileListHrefs(html), [
          "/proxy/5500/subfolder/",
          "/proxy/5500/subfolder/nested/page.html",
        ]);
        assert.deepStrictEqual(getBreadcrumbHrefs(html), [
          "/proxy/5500/",
          "/proxy/5500/subfolder",
          "/proxy/5500/subfolder/nested",
        ]);
        assertSameOrigin(getHrefs(html), `${ORIGIN}/proxy/5500/subfolder/nested/`, ORIGIN);
      });
    });
  }

  describe("with a running five-server", function () {
    this.timeout(20_000);

    const fiveServer = new FiveServer();
    let origin: string;

    before(async () => {
      await fiveServer.start({ root, port: 0, open: false, logLevel: 0 });
      const address = fiveServer.httpServer.address();
      if (!address || typeof address === "string") throw new Error("five-server did not listen on a port");
      origin = `http://127.0.0.1:${address.port}`;
    });

    after(async () => {
      await fiveServer.shutdown();
    });

    it("every link reachable from / stays on the server and resolves", async () => {
      const visited = new Set<string>();
      const queue = ["/"];

      while (queue.length > 0) {
        const pathname = queue.shift() as string;
        if (visited.has(pathname)) continue;
        visited.add(pathname);

        const res = await fetch(`${origin}${pathname}`);
        assert.strictEqual(res.status, 200, `GET ${pathname} returned ${res.status}`);
        if (!/text\/html/.test(res.headers.get("content-type") || "")) continue;

        const hrefs = getHrefs(await res.text());
        assertSameOrigin(hrefs, `${origin}${pathname}`, origin);
        for (const href of hrefs) queue.push(new URL(href, `${origin}${pathname}`).pathname);
      }

      for (const expected of [
        "/subfolder/",
        "/subfolder/nested/",
        "/subfolder/file.html",
        "/subfolder/nested/page.html",
        "/subfolder/notes.md.preview",
        "/my%20folder/hello%20world.html",
      ]) {
        assert.ok(visited.has(expected), `the crawl did not reach ${expected}`);
      }
    });
  });
});
