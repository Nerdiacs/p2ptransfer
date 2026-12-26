// Command minify bundles and optionally minifies frontend scripts/styles,
// hashes them, and writes HTML plus a manifest consumed by the embedded Go
// server. It is a separate Go module so esbuild never enters the server's
// dependency graph.
package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/evanw/esbuild/pkg/api"
)

var (
	commentRE = regexp.MustCompile(`(?s)<!--.*?-->`)
	spaceRE   = regexp.MustCompile(`\s+`)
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

	worker, err := bundle(*webDir, "worker", "src/workers/analyze.worker.js", api.FormatIIFE, nil, minify)
	if err != nil {
		die("worker bundle: %v", err)
	}
	workerURL := "/assets/" + worker.name
	defines := map[string]string{
		"__WORKER_URL__": `"` + workerURL + `"`,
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
	css, err := bundleCSS(*webDir, minify)
	if err != nil {
		die("css bundle: %v", err)
	}

	for _, a := range []asset{worker, app, landing, css} {
		if err := os.WriteFile(filepath.Join(assetsDir, a.name), a.data, 0o644); err != nil {
			die("write %s: %v", a.name, err)
		}
	}

	manifest := map[string]string{
		"worker":  workerURL,
		"app":     "/assets/" + app.name,
		"landing": "/assets/" + landing.name,
		"css":     "/assets/" + css.name,
	}
	manifestJSON, err := json.Marshal(manifest)
	if err != nil {
		die("encode manifest: %v", err)
	}
	if err := os.WriteFile(filepath.Join(*outDir, "manifest.json"), manifestJSON, 0o644); err != nil {
		die("write manifest: %v", err)
	}

	for _, page := range []struct{ src, dst, js string }{
		{"index.html", "index.html", manifest["landing"]},
		{"app.html", "app.html", manifest["app"]},
	} {
		raw, err := os.ReadFile(filepath.Join(*webDir, page.src))
		if err != nil {
			die("read %s: %v", page.src, err)
		}
		html := strings.ReplaceAll(string(raw), "{{CSS}}", manifest["css"])
		html = strings.ReplaceAll(html, "{{JS}}", page.js)
		if minify {
			html = minifyHTML(html)
		}
		if err := os.WriteFile(filepath.Join(*outDir, page.dst), []byte(html), 0o644); err != nil {
			die("write %s: %v", page.dst, err)
		}
	}

	fmt.Printf("%s: built %s (%d B), %s (%d B), %s (%d B), %s (%d B)\n",
		*mode, app.name, len(app.data), landing.name, len(landing.data), worker.name, len(worker.data), css.name, len(css.data))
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

func bundleCSS(webDir string, minify bool) (asset, error) {
	res := api.Build(api.BuildOptions{
		EntryPoints:       []string{filepath.Join(webDir, "src/app.css")},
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
	hash := strings.TrimPrefix(stripExt(out.Path), "app.")
	return asset{name: base, hash: strings.ToLower(hash), data: out.Contents}, nil
}

func minifyHTML(input string) string {
	s := commentRE.ReplaceAllString(input, "")
	s = spaceRE.ReplaceAllString(s, " ")
	s = strings.TrimSpace(s)
	return s
}
