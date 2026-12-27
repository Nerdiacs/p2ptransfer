// Command minify bundles and optionally minifies frontend scripts/styles,
// hashes them, and writes HTML plus a manifest consumed by the embedded Go
// server. It is a separate Go module so esbuild never enters the server's
// dependency graph.
package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"

	"github.com/evanw/esbuild/pkg/api"
)

var (
	commentRE     = regexp.MustCompile(`(?s)<!--.*?-->`)
	spaceRE       = regexp.MustCompile(`\s+`)
	assetRefRE    = regexp.MustCompile(`\{\{ASSET:([a-z0-9.-]+)\}\}`)
	placeholderRE = regexp.MustCompile(`\{\{[A-Z][A-Z0-9_]*\}\}`)
)

func die(format string, args ...any) {
	fmt.Fprintf(os.Stderr, "minify: "+format+"\n", args...)
	os.Exit(1)
}

func main() {
	webDir := flag.String("web", "web", "web source directory")
	outDir := flag.String("out", "", "output directory (for example dist/release/web)")
	mode := flag.String("mode", "release", "build mode: release (minified) or dev (readable)")

	flag.Parse()

	minify, err := modeMinifies(*mode)
	if err != nil {
		die("%v", err)
	}
	if *outDir == "" {
		die("-out is required")
	}
	webAbs, err := filepath.Abs(*webDir)
	if err != nil {
		die("resolve web dir: %v", err)
	}
	outAbs, err := filepath.Abs(*outDir)
	if err != nil {
		die("resolve output dir: %v", err)
	}
	if pathContains(outAbs, webAbs) || pathContains(webAbs, outAbs) {
		die("output directory must not overlap the web source directory")
	}

	assetsDir := filepath.Join(*outDir, "assets")
	if err := os.RemoveAll(*outDir); err != nil {
		die("clean output: %v", err)
	}
	if err := os.MkdirAll(assetsDir, 0o755); err != nil {
		die("create output: %v", err)
	}

	staticURLs, staticAssets, err := buildStaticAssets(*webDir)
	if err != nil {
		die("static assets: %v", err)
	}
	logoURL, err := requireStaticURL(staticURLs, "icon-192.png")
	if err != nil {
		die("static assets: %v", err)
	}

	worker, err := bundle(*webDir, "worker", "src/workers/analyze.worker.js", api.FormatIIFE, nil, minify)
	if err != nil {
		die("worker bundle: %v", err)
	}
	workerURL := "/assets/" + worker.name
	defines := map[string]string{
		"__WORKER_URL__": `"` + workerURL + `"`,
		"__LOGO_URL__":   `"` + logoURL + `"`,
		"__BUILD_ID__":   `"` + shortHash(worker.hash+"app") + `"`,
	}
	app, err := bundle(*webDir, "app", "src/app.js", api.FormatESModule, defines, minify)
	if err != nil {
		die("app bundle: %v", err)
	}
	landing, err := bundle(*webDir, "landing", "src/landing.js", api.FormatESModule, defines, minify)
	if err != nil {
		die("landing bundle: %v", err)
	}
	css, err := bundleCSS(*webDir, "src/app.css", "app", minify)
	if err != nil {
		die("css bundle: %v", err)
	}
	// Classic (IIFE) script: a sandboxed opaque-origin document cannot use a
	// CORS-mode module fetch for its own same-origin bundle.
	preview, err := bundle(*webDir, "preview", "src/preview/frame.js", api.FormatIIFE, nil, minify)
	if err != nil {
		die("preview bundle: %v", err)
	}
	previewCSS, err := bundleCSS(*webDir, "src/preview/frame.css", "preview", minify)
	if err != nil {
		die("preview css bundle: %v", err)
	}

	webmanifestData, err := buildWebmanifest(*webDir, minify, staticURLs)
	if err != nil {
		die("webmanifest: %v", err)
	}
	webmanifest := hashedAsset("site", ".webmanifest", webmanifestData)

	allAssets := []asset{worker, app, landing, css, preview, previewCSS}
	allAssets = append(allAssets, staticAssets...)
	allAssets = append(allAssets, webmanifest)
	for _, a := range allAssets {
		if err := os.WriteFile(filepath.Join(assetsDir, a.name), a.data, 0o644); err != nil {
			die("write %s: %v", a.name, err)
		}
	}

	buildManifest := map[string]string{
		"worker":     workerURL,
		"app":        "/assets/" + app.name,
		"landing":    "/assets/" + landing.name,
		"css":        "/assets/" + css.name,
		"preview":    "/assets/" + preview.name,
		"previewCss": "/assets/" + previewCSS.name,
	}
	manifestJSON, err := json.Marshal(buildManifest)
	if err != nil {
		die("encode manifest: %v", err)
	}
	if err := os.WriteFile(filepath.Join(*outDir, "manifest.json"), manifestJSON, 0o644); err != nil {
		die("write manifest: %v", err)
	}

	favicon, err := requireStaticURL(staticURLs, "favicon.ico")
	if err != nil {
		die("static assets: %v", err)
	}
	appleTouchIcon, err := requireStaticURL(staticURLs, "apple-touch-icon.png")
	if err != nil {
		die("static assets: %v", err)
	}
	for _, page := range []struct{ src, dst, js, css string }{
		{"index.html", "index.html", buildManifest["landing"], buildManifest["css"]},
		{"app.html", "app.html", buildManifest["app"], buildManifest["css"]},
		{"preview.html", "preview.html", buildManifest["preview"], buildManifest["previewCss"]},
	} {
		raw, err := os.ReadFile(filepath.Join(*webDir, page.src))
		if err != nil {
			die("read %s: %v", page.src, err)
		}
		html := renderHTML(string(raw), page.css, page.js, "/assets/"+webmanifest.name, favicon, appleTouchIcon, logoURL)
		if missing := placeholderRE.FindString(html); missing != "" {
			die("%s: unresolved placeholder %s", page.src, missing)
		}
		if minify {
			html = minifyHTML(html)
		}
		if err := os.WriteFile(filepath.Join(*outDir, page.dst), []byte(html), 0o644); err != nil {
			die("write %s: %v", page.dst, err)
		}
	}

	fmt.Printf("%s: built %s (%d B), %s (%d B), %s (%d B), %s (%d B), preview %s (%d B)\n",
		*mode, app.name, len(app.data), landing.name, len(landing.data), worker.name, len(worker.data), css.name, len(css.data), preview.name, len(preview.data))
}

func buildStaticAssets(webDir string) (map[string]string, []asset, error) {
	dir := filepath.Join(webDir, "static", "pwa")
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, nil, fmt.Errorf("read %s: %w", dir, err)
	}
	urls := make(map[string]string)
	var assets []asset
	for _, entry := range entries {
		if entry.IsDir() || strings.HasPrefix(entry.Name(), ".") {
			continue
		}
		ext := strings.ToLower(filepath.Ext(entry.Name()))
		if ext != ".png" && ext != ".ico" {
			continue
		}
		base := strings.ToLower(strings.TrimSuffix(entry.Name(), filepath.Ext(entry.Name())))
		if !validStaticBase(base) {
			return nil, nil, fmt.Errorf("invalid static asset name %q", entry.Name())
		}
		data, err := os.ReadFile(filepath.Join(dir, entry.Name()))
		if err != nil {
			return nil, nil, fmt.Errorf("read %s: %w", entry.Name(), err)
		}
		a := hashedAsset(base, ext, data)
		urls[entry.Name()] = "/assets/" + a.name
		assets = append(assets, a)
	}
	return urls, assets, nil
}

func validStaticBase(base string) bool {
	if base == "" {
		return false
	}
	for _, r := range base {
		if !((r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-') {
			return false
		}
	}
	return true
}

func buildWebmanifest(webDir string, minify bool, staticURLs map[string]string) ([]byte, error) {
	raw, err := os.ReadFile(filepath.Join(webDir, "site.webmanifest"))
	if err != nil {
		return nil, fmt.Errorf("read site.webmanifest: %w", err)
	}
	rendered, missing := replaceAssetRefs(string(raw), staticURLs)
	if len(missing) > 0 {
		return nil, fmt.Errorf("missing static assets for %s", strings.Join(missing, ", "))
	}
	if !json.Valid([]byte(rendered)) {
		return nil, fmt.Errorf("rendered site.webmanifest is not valid JSON")
	}
	if !minify {
		return []byte(rendered), nil
	}
	var compact bytes.Buffer
	if err := json.Compact(&compact, []byte(rendered)); err != nil {
		return nil, err
	}
	return compact.Bytes(), nil
}

func replaceAssetRefs(input string, staticURLs map[string]string) (string, []string) {
	missing := make(map[string]struct{})
	output := assetRefRE.ReplaceAllStringFunc(input, func(token string) string {
		match := assetRefRE.FindStringSubmatch(token)
		url, ok := staticURLs[match[1]]
		if !ok {
			missing[match[1]] = struct{}{}
			return token
		}
		return url
	})
	missingNames := make([]string, 0, len(missing))
	for name := range missing {
		missingNames = append(missingNames, name)
	}
	sort.Strings(missingNames)
	return output, missingNames
}

func requireStaticURL(staticURLs map[string]string, name string) (string, error) {
	url, ok := staticURLs[name]
	if !ok {
		return "", fmt.Errorf("missing required static asset %s", name)
	}
	return url, nil
}

func hashedAsset(base, ext string, data []byte) asset {
	sum := sha256.Sum256(data)
	hash := fmt.Sprintf("%x", sum[:6])
	return asset{name: base + "." + hash + ext, hash: hash, data: data}
}

func pathContains(parent, child string) bool {
	rel, err := filepath.Rel(parent, child)
	if err != nil {
		return false
	}
	return rel == "." || (rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)))
}

func modeMinifies(mode string) (bool, error) {
	switch mode {
	case "release":
		return true, nil
	case "dev":
		return false, nil
	default:
		return false, fmt.Errorf("unknown mode %q (want release or dev)", mode)
	}
}

type asset struct {
	name string
	hash string
	data []byte
}

func shortHash(s string) string {
	// FNV-1a is only used for a human-readable build id, never for security.
	var h uint32 = 2166136261
	for i := 0; i < len(s); i++ {
		h ^= uint32(s[i])
		h *= 16777619
	}
	return fmt.Sprintf("%08x", h)
}

func stripExt(path string) string {
	base := filepath.Base(path)
	return strings.TrimSuffix(base, filepath.Ext(base))
}

func bundle(webDir, name, entry string, format api.Format, defines map[string]string, minify bool) (asset, error) {
	opts := api.BuildOptions{
		EntryPoints:       []string{filepath.Join(webDir, entry)},
		Bundle:            true,
		Write:             false,
		Outdir:            filepath.Join(webDir, ".asset-tmp"),
		Format:            format,
		Platform:          api.PlatformBrowser,
		Target:            api.ES2022,
		MinifyWhitespace:  minify,
		MinifyIdentifiers: minify,
		MinifySyntax:      minify,
		LegalComments:     api.LegalCommentsNone,
		Charset:           api.CharsetUTF8,
		TreeShaking:       api.TreeShakingTrue,
		LogLevel:          api.LogLevelSilent,
		Define:            defines,
		EntryNames:        "[name].[hash]",
	}
	res := api.Build(opts)
	if len(res.Errors) > 0 {
		return asset{}, fmt.Errorf("%s", res.Errors[0].Text)
	}
	if len(res.OutputFiles) != 1 {
		return asset{}, fmt.Errorf("expected one output, got %d", len(res.OutputFiles))
	}
	out := res.OutputFiles[0]
	base := strings.ToLower(stripExt(out.Path)) + ".js"
	hash := strings.TrimPrefix(stripExt(out.Path), name+".")
	return asset{name: base, hash: strings.ToLower(hash), data: out.Contents}, nil
}

func bundleCSS(webDir, entry, name string, minify bool) (asset, error) {
	res := api.Build(api.BuildOptions{
		EntryPoints:       []string{filepath.Join(webDir, entry)},
		Bundle:            true,
		Write:             false,
		Outdir:            filepath.Join(webDir, ".asset-tmp"),
		MinifyWhitespace:  minify,
		MinifyIdentifiers: false,
		MinifySyntax:      minify,
		LegalComments:     api.LegalCommentsNone,
		Loader:            map[string]api.Loader{".css": api.LoaderCSS},
		LogLevel:          api.LogLevelSilent,
		EntryNames:        "[name].[hash]",
	})
	if len(res.Errors) > 0 {
		return asset{}, fmt.Errorf("%s", res.Errors[0].Text)
	}
	if len(res.OutputFiles) != 1 {
		return asset{}, fmt.Errorf("expected one css output, got %d", len(res.OutputFiles))
	}
	out := res.OutputFiles[0]
	base := strings.ToLower(stripExt(out.Path)) + ".css"
	hash := strings.TrimPrefix(stripExt(out.Path), name+".")
	return asset{name: base, hash: strings.ToLower(hash), data: out.Contents}, nil
}

func renderHTML(raw, css, js, manifest, favicon, appleTouchIcon, logo string) string {
	return strings.NewReplacer(
		"{{CSS}}", css,
		"{{JS}}", js,
		"{{MANIFEST}}", manifest,
		"{{FAVICON}}", favicon,
		"{{APPLE_TOUCH_ICON}}", appleTouchIcon,
		"{{LOGO}}", logo,
	).Replace(raw)
}

func minifyHTML(input string) string {
	s := commentRE.ReplaceAllString(input, "")
	s = spaceRE.ReplaceAllString(s, " ")
	s = strings.TrimSpace(s)
	return s
}
