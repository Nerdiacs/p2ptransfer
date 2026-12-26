package main

import (
	"crypto/sha256"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strings"
)

type changeKind uint8

const (
	kindNone changeKind = iota
	kindGo
	kindWeb
)

type fileStamp [sha256.Size]byte

type snapshot map[string]fileStamp

func classify(rel string) changeKind {
	rel = filepath.ToSlash(rel)
	if rel == "go.mod" || rel == "go.sum" {
		return kindGo
	}
	if rel == "web/index.html" || rel == "web/app.html" || rel == "web/site.webmanifest" ||
		strings.HasPrefix(rel, "web/src/") || strings.HasPrefix(rel, "web/static/") {
		return kindWeb
	}
	if !strings.Contains(rel, "/") {
		if strings.HasSuffix(rel, ".go") && !strings.HasSuffix(rel, "_test.go") {
			return kindGo
		}
		return kindNone
	}
	if strings.HasPrefix(rel, "cmd/") || strings.HasPrefix(rel, "internal/") {
		if strings.HasSuffix(rel, ".go") && !strings.HasSuffix(rel, "_test.go") {
			return kindGo
		}
		return kindNone
	}
	if strings.HasPrefix(rel, "tools/minify/") {
		base := path.Base(rel)
		if base == "go.mod" || base == "go.sum" {
			return kindWeb
		}
		if strings.HasSuffix(rel, ".go") && !strings.HasSuffix(rel, "_test.go") {
			return kindWeb
		}
	}
	return kindNone
}

func skipDir(rel string) bool {
	switch rel {
	case ".git", "dist", "e2e", "docs", "node_modules", "web/tests", "tools/dev":
		return true
	}
	return path.Base(rel) == "node_modules"
}

func scan(root string) (snapshot, error) {
	files := make(snapshot)
	err := filepath.WalkDir(root, func(full string, entry fs.DirEntry, err error) error {
		if err != nil {
			if os.IsNotExist(err) {
				return nil
			}
			return err
		}
		rel, err := filepath.Rel(root, full)
		if err != nil {
			return err
		}
		rel = filepath.ToSlash(rel)
		if entry.IsDir() {
			if rel == "." {
				return nil
			}
			if skipDir(rel) {
				return filepath.SkipDir
			}
			return nil
		}
		if classify(rel) == kindNone {
			return nil
		}
		file, err := os.Open(full)
		if err != nil {
			if os.IsNotExist(err) {
				return nil
			}
			return err
		}
		hash := sha256.New()
		_, copyErr := io.Copy(hash, file)
		closeErr := file.Close()
		if copyErr != nil {
			if os.IsNotExist(copyErr) {
				return nil
			}
			return copyErr
		}
		if closeErr != nil {
			return closeErr
		}
		var stamp fileStamp
		copy(stamp[:], hash.Sum(nil))
		files[rel] = stamp
		return nil
	})
	if err != nil {
		return nil, err
	}
	return files, nil
}

func changed(previous, current snapshot) (changed, web bool) {
	mark := func(rel string) {
		changed = true
		if classify(rel) == kindWeb {
			web = true
		}
	}
	for rel, stamp := range current {
		if old, ok := previous[rel]; !ok || old != stamp {
			mark(rel)
		}
	}
	for rel := range previous {
		if _, ok := current[rel]; !ok {
			mark(rel)
		}
	}
	return changed, web
}
