// The app folder of a packaged VSRustium, the same on every OS (port/tools/package-linux, port/tools/package-app):
// package.json, the extension host bundle, the upstream media the workbench reads,
// the shipped built-in extensions (port/tools/shipped-files.ts, with port/patches/extensions-*.patch applied) with the
// packages they and the host resolve, the licenses; and the update feed entries of port/notes.md "Update feed".
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { inertPackages, portBuiltins, shippedBuiltins } from './shipped-files.ts';
import { vscodeSrc } from './vscode-src.ts';

const root = join(import.meta.dir, '../..');

// A latest build is a VS Code stable build, quality `stable`; a pre-release is an Insiders build: quality `insider` and
// version `<VERSION>-insider`, as gulpfile.vscode.ts writes them. `commit` and `date` identify the build to the update
// service (update.rs `Build`); `release`, the port's build of that version, comes from port/product.json. Env: VERSION,
// PRERELEASE=1, PRODUCT (a JSON object merged in, for tests).
export async function buildProduct() {
	const prerelease = process.env.PRERELEASE === '1';
	const version = (process.env.VERSION ?? JSON.parse(readFileSync(join(vscodeSrc, 'package.json'), 'utf8')).version) + (prerelease ? '-insider' : '');
	return {
		...JSON.parse(readFileSync(join(vscodeSrc, 'product.json'), 'utf8')),
		...JSON.parse(readFileSync(join(root, 'port/product.json'), 'utf8')),
		version,
		quality: prerelease ? 'insider' : 'stable',
		commit: (await Bun.$`git rev-parse HEAD`.cwd(root).text()).trim(),
		date: new Date().toISOString(),
		...JSON.parse(process.env.PRODUCT ?? '{}'),
	};
}

// Copies the app files into `app`; `platform-arch` (VS Code's target platform name) picks ripgrep's binary.
// Returns the .pnpm entries copied (entry id -> source folder), for rebuildNativeModule.
export async function copyAppFiles(app: string, extensionsDir: string, platform: string, arch: string) {
	cpSync(join(vscodeSrc, 'package.json'), join(app, 'package.json'));
	cpSync(join(root, 'out-exthost/bootstrap-exthost.js'), join(app, 'out-exthost/bootstrap-exthost.js'));
	// The upstream files the workbench reads at runtime (accessibility_signals.rs, webview_panels.rs, update_title_bar.rs).
	for (const entry of ['src/vs/platform/accessibilitySignal/browser/media', 'src/vs/workbench/contrib/webview/browser/pre', 'src/vs/workbench/browser/media/code-icon.svg']) {
		cpSync(join(vscodeSrc, entry), join(app, entry), { recursive: true });
	}

	// Packages keep pnpm's layout: each .pnpm/<id> entry is copied whole with its relative links, and a package a
	// built-in or the host needs is linked from its node_modules folder to that entry.
	const copiedEntries = new Map<string, string>();
	const visited = new Set<string>();
	const copyPackage = (realPath: string) => {
		const normalized = realPath.replaceAll('\\', '/');
		const marker = '/node_modules/.pnpm/';
		const at = normalized.indexOf(marker);
		if (at < 0) {
			throw new Error(`not a pnpm package: ${realPath}`);
		}
		const entryId = normalized.slice(at + marker.length).split('/')[0];
		if (!copiedEntries.has(entryId)) {
			const source = realPath.slice(0, at + marker.length) + entryId;
			copiedEntries.set(entryId, source);
			// build/lib/copilot.ts: ripgrep-universal ships the target's binary only.
			const otherPlatform = new RegExp(`/@vscode/ripgrep-universal/bin/(?!${platform}-${arch}(/|$))`);
			// build/.moduleignore: of a native module's build only build/Release/*.node ships, not node-gyp's object files.
			const gypIntermediates = /\/build\/Release\/(obj\.target|\.deps)(\/|$)/;
			cpSync(source, join(app, 'node_modules/.pnpm', entryId), {
				recursive: true,
				verbatimSymlinks: true,
				filter: source => {
					const s = source.replaceAll('\\', '/');
					return !otherPlatform.test(s) && !gypIntermediates.test(s);
				},
			});
		}
		return join(app, 'node_modules/.pnpm', normalized.slice(at + marker.length));
	};
	// Copies the dependencies of the package at `dir` (a real path) transitively; returns name -> copied path.
	const copyDependencies = (dir: string, names: string[]) => {
		const copied = new Map<string, string>();
		for (const name of names) {
			if (inertPackages.includes(name)) {
				continue;
			}
			const found = resolvePackage(name, dir);
			if (!found) {
				continue;
			}
			copied.set(name, copyPackage(found));
			if (!visited.has(found)) {
				visited.add(found);
				const manifest = JSON.parse(readFileSync(join(found, 'package.json'), 'utf8'));
				copyDependencies(found, Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies }));
			}
		}
		return copied;
	};

	const skipped = /(^|\/)(src|test|tests|node_modules|\.vscode)(\/|$)|\.(ts|map)$/;
	for (const extension of shippedBuiltins(extensionsDir)) {
		const target = join(app, 'extensions', basename(extension));
		cpSync(extension, target, { recursive: true, filter: source => !skipped.test(relative(extension, source).replaceAll('\\', '/')) });
		const manifest = JSON.parse(readFileSync(join(extension, 'package.json'), 'utf8'));
		// Upstream bundles every built-in and ships no node_modules; the port runs the unbundled `out`, so it ships the
		// dependencies that code loads (mermaid-markdown-features' are inputs of its prebuilt webviews, 300 MB), dev ones
		// included: the bundle inlines them (markdown-language-features' `@vscode/hubrpc`). A package named as a Node module
		// (emmet's `util`) never loads.
		const code = [...new Bun.Glob('**/*.{js,cjs,mjs}').scanSync(target)].map(file => readFileSync(join(target, file), 'utf8')).join('\n');
		const loaded = (name: string) => new RegExp(`(require(\\.resolve)?\\(|import\\(|from )\\s*['"]${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"/]`).test(code);
		for (const [name, path] of copyDependencies(extension, Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies, ...manifest.devDependencies }).filter(name => loaded(name) && !isBuiltin(name)))) {
			link(path, join(target, 'node_modules', name));
		}
	}
	// The Open VSX ones ship their bundled node_modules.
	for (const extension of portBuiltins(`${platform}-${arch}`)) {
		cpSync(extension, join(app, 'extensions', basename(extension)), { recursive: true, filter: source => !/\.(ts|map)$/.test(source) });
	}
	for (const patch of new Bun.Glob('port/patches/extensions-*.patch').scanSync(root)) {
		await Bun.$`patch -s -p1 -d ${app} -i ${join(root, patch)}`;
	}
	// typescript-language-features runs the TypeScript the build puts in extensions/node_modules (typescript.tsdk default).
	for (const [name, path] of copyDependencies(extensionsDir, ['typescript'])) {
		link(path, join(app, 'extensions/node_modules', name));
	}
	// The extension host bundle keeps its packages external; codicons and ripgrep are read by the workbench and search,
	// vscode-languagedetection by the language detection worker.
	const hostPackages = ['@vscode/proxy-agent', '@vscode/ripgrep-universal', '@vscode/spdlog', 'http-proxy-agent', 'https-proxy-agent', 'kerberos', 'minimist', 'undici', 'vscode-regexpp', '@vscode/codicons', '@vscode/vscode-languagedetection'];
	for (const [name, path] of copyDependencies(vscodeSrc, hostPackages)) {
		link(path, join(app, 'node_modules', name));
	}
	// The encoding guess worker (encoding_guess/worker.mjs, embedded in the binary) loads these from the app's
	// node_modules; upstream's notices come from its build, so their licenses are appended to the shipped copy.
	const guessPackages = ['jschardet', '@vscode/iconv-lite-umd'];
	let notices = readFileSync(join(vscodeSrc, 'ThirdPartyNotices.txt'), 'utf8');
	for (const [name, path] of copyDependencies(vscodeSrc, guessPackages)) {
		link(path, join(app, 'node_modules', name));
		const manifest = JSON.parse(readFileSync(join(path, 'package.json'), 'utf8'));
		const license = readFileSync(join(path, 'LICENSE'), 'utf8').trim();
		notices += `\n\n---------------------------------------------------------\n\n${name} ${manifest.version}\n${manifest.homepage ?? manifest.repository?.url ?? ''}\n\n${license}\n\n---------------------------------------------------------\n`;
	}
	// The files crate embeds iconv-lite's cp950 table (files/src/cp950.json).
	const cp950License = readFileSync(join(root, 'native/crates/files/src/cp950.LICENSE'), 'utf8').trim();
	notices += `\n\n---------------------------------------------------------\n\niconv-lite 0.7.2 (cp950 table)\nhttps://github.com/pillarjs/iconv-lite\n\n${cp950License}\n\n---------------------------------------------------------\n`;
	// The terminal links libghostty-vt and the libraries it bundles (native/crates/ghostty_vt).
	notices += `\n${readFileSync(join(root, 'native/crates/ghostty_vt/NOTICES.txt'), 'utf8')}`;
	writeFileSync(join(app, 'ThirdPartyNotices.txt'), notices);
	cpSync(join(root, 'LICENSE.txt'), join(app, 'LICENSE.txt'));
	cpSync(join(root, 'NOTICE.txt'), join(app, 'NOTICE.txt'));

	// A pnpm entry links its dev and peer dependencies too; the ones not copied would dangle (or still point to upstream/ on Windows).
	const removed = removeDanglingLinks(app, app, copiedEntries);
	console.log(`removed ${removed} links to packages that are not shipped`);
	return copiedEntries;
}

// node-gyp rebuild of a copied package's native module `file` (under `app`) for the target, in a scratch copy of its
// source .pnpm entry's node_modules with the links resolved: gyp writes makefiles for node-addon-api's gyp targets
// relative to the package. `nodeGypArgs` adds the target, e.g. ['--arch=x64']. A module the source builds nothing
// for is deleted.
export async function rebuildNativeModule(file: string, app: string, copiedEntries: Map<string, string>, nodeGypArgs: string[]) {
	const [entryId, , ...rest] = relative(join(app, 'node_modules/.pnpm'), file).replaceAll('\\', '/').split('/');
	const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'vsrustium-native-')));
	const nodeModules = join(scratch, 'node_modules');
	cpSync(join(copiedEntries.get(entryId)!, 'node_modules'), nodeModules, { recursive: true, dereference: true });
	let packageDir = dirname(join(nodeModules, ...rest));
	while (!existsSync(join(packageDir, 'binding.gyp'))) {
		packageDir = dirname(packageDir);
	}
	const nodeGyp = await installNodeGyp();
	await Bun.$`${nodeGyp} rebuild ${nodeGypArgs}`.cwd(packageDir).quiet();
	const built = join(nodeModules, ...rest);
	// A binding.gyp with no sources on this OS (@vscode/fs-copyfile off macOS) builds nothing: the package does without.
	if (existsSync(built)) {
		cpSync(built, file);
		console.log(`rebuilt ${relative(app, file)}`);
	} else {
		rmSync(file);
		console.log(`removed ${relative(app, file)}: its binding.gyp builds nothing here`);
	}
	rmSync(scratch, { recursive: true, force: true });
}

// node-gyp from port/tools/node-gyp's lockfile: `npm ci` checks every package's integrity. Installed once per run.
let nodeGyp: string | undefined;
async function installNodeGyp() {
	if (nodeGyp) {
		return nodeGyp;
	}
	const dir = join(process.env.CARGO_TARGET_DIR ?? join(root, 'native/target'), 'node-gyp');
	mkdirSync(dir, { recursive: true });
	for (const file of ['package.json', 'package-lock.json']) {
		cpSync(join(root, 'port/tools/node-gyp', file), join(dir, file));
	}
	await Bun.$`npm ci --silent`.cwd(dir);
	nodeGyp = join(dir, 'node_modules/.bin', process.platform === 'win32' ? 'node-gyp.cmd' : 'node-gyp');
	return nodeGyp;
}

// The version users see (product.rs `with_release`): `1.148.0.1`, `1.148.0.1-insider`. Extensions keep `version`.
export function displayVersion(product: { version: string; release: number }) {
	const [numbers, quality] = product.version.split('-', 2);
	return `${numbers}.${product.release}${quality ? `-${quality}` : ''}`;
}

// The update archive's feed entries (port/notes.md "Update feed"), written next to `archive`: the archive goes on the
// release tagged TAG (default v<display version>), the entries on the feeds the GitHub release channels read.
export async function writeFeedEntries(archive: string, product: { version: string; release: number; commit: string; date: string; quality: string; updateUrl: string }, platform: string, arch: string) {
	const dir = dirname(archive);
	const prerelease = product.quality !== 'stable';
	const sha256hash = new Bun.CryptoHasher('sha256').update(await Bun.file(archive).arrayBuffer()).digest('hex');
	const tag = process.env.TAG ?? `v${displayVersion(product)}`;
	// productVersion stays semver: builds from before `release` parse it as one and ignore the field.
	const entry = { version: product.commit, productVersion: product.version, release: product.release, timestamp: Date.parse(product.date), url: `${product.updateUrl}/download/${tag}/${basename(archive)}`, sha256hash, prerelease };
	const latestFeed = `${platform}-${arch}.json`;
	const preReleaseFeed = `${platform}-${arch}-prerelease.json`;
	const feeds = prerelease ? [preReleaseFeed] : [latestFeed, preReleaseFeed];
	// A pre-release leaves no stable entry of an earlier run behind.
	rmSync(join(dir, latestFeed), { force: true });
	for (const feed of feeds) {
		writeFileSync(join(dir, feed), JSON.stringify(entry, null, '\t'));
	}
	console.log(`update: ${archive} (${sha256hash}), ${feeds.join(', ')} for ${prerelease ? 'a pre-release' : 'a release'} tagged ${tag}`);
}

function resolveRealPath(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		// Bun on Windows throws EPERM in realpathSync on NTFS junctions; follow the link target directly.
		let current = resolve(path);
		for (let depth = 0; depth < 16; depth++) {
			if (!lstatSync(current).isSymbolicLink()) {
				return current;
			}
			current = resolve(dirname(current), readlinkSync(current));
		}
		return current;
	}
}

function resolvePackage(name: string, from: string): string | undefined {
	for (let dir = resolveRealPath(from); ; dir = dirname(dir)) {
		const candidate = join(dir, 'node_modules', name);
		if (existsSync(join(candidate, 'package.json'))) {
			return resolveRealPath(candidate);
		}
		if (dir === dirname(dir)) {
			return undefined;
		}
	}
}

function link(target: string, at: string) {
	mkdirSync(dirname(at), { recursive: true });
	if (process.platform === 'win32') {
		// Windows zip extractors (Explorer) do not preserve symlinks, and unprivileged users may lack symlink permissions.
		cpSync(target, at, { recursive: true, dereference: true });
	} else {
		symlinkSync(relative(dirname(at), target), at);
	}
}

function removeDanglingLinks(dir: string, app: string, copiedEntries: Map<string, string>): number {
	let removed = 0;
	const pnpmRoot = join(app, 'node_modules/.pnpm');
	for (const entry of readdirSync(dir)) {
		const path = join(dir, entry);
		const stat = lstatSync(path);
		if (stat.isSymbolicLink()) {
			const raw = readlinkSync(path).replaceAll('\\', '/');
			const match = raw.match(/\/node_modules\/\.pnpm\/([^/]+)\/(.*)$/);
			if (match && !copiedEntries.has(match[1])) {
				rmSync(path, { recursive: true, force: true });
				removed++;
			} else if (!existsSync(path)) {
				rmSync(path, { force: true });
				removed++;
			} else if (process.platform === 'win32' && match && copiedEntries.has(match[1])) {
				// Retarget pnpm's absolute Windows junction from upstream/ to the copied entry inside app/.
				const insideApp = join(pnpmRoot, match[1], match[2]);
				if (existsSync(insideApp) && resolve(dirname(path), raw) !== resolve(insideApp)) {
					rmSync(path, { recursive: true, force: true });
					symlinkSync(insideApp, path, 'junction');
				}
			}
		} else if (stat.isDirectory()) {
			removed += removeDanglingLinks(path, app, copiedEntries);
		}
	}
	return removed;
}
