package stats

import (
	"math"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
)

func TestDisabledStoreDoesNoIO(t *testing.T) {
	s, err := Open("")
	if err != nil {
		t.Fatal(err)
	}
	if s != nil {
		t.Fatal("empty path should return a nil disabled store")
	}
	var nilStore *Store
	if nilStore.Value() != 0 || nilStore.Increment() != nil {
		t.Fatal("nil store should behave as disabled")
	}
}

func TestOpenPersistsAcrossReopen(t *testing.T) {
	path := filepath.Join(t.TempDir(), "stats")
	s, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if s.Value() != 0 {
		t.Fatalf("fresh value = %d, want 0", s.Value())
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("mode = %o, want 600", info.Mode().Perm())
	}
	if data, err := os.ReadFile(path); err != nil || string(data) != "0\n" {
		t.Fatalf("fresh file = %q, err=%v", data, err)
	}
	for i := 0; i < 3; i++ {
		if err := s.Increment(); err != nil {
			t.Fatal(err)
		}
	}
	if data, err := os.ReadFile(path); err != nil || string(data) != "3\n" {
		t.Fatalf("file after increments = %q, err=%v", data, err)
	}
	reopened, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if reopened.Value() != 3 {
		t.Fatalf("reopened value = %d, want 3", reopened.Value())
	}
	if err := reopened.Increment(); err != nil {
		t.Fatal(err)
	}
	if reopened.Value() != 4 {
		t.Fatalf("value = %d, want 4", reopened.Value())
	}
}

func TestOpenAcceptsCanonicalValues(t *testing.T) {
	for _, tc := range []struct {
		data string
		want uint64
	}{
		{"0\n", 0},
		{"7\n", 7},
		{"7", 7},
		{strconv.FormatUint(math.MaxUint64, 10) + "\n", math.MaxUint64},
	} {
		path := filepath.Join(t.TempDir(), "stats")
		if err := os.WriteFile(path, []byte(tc.data), 0o600); err != nil {
			t.Fatal(err)
		}
		s, err := Open(path)
		if err != nil {
			t.Fatalf("%q: %v", tc.data, err)
		}
		if s.Value() != tc.want {
			t.Fatalf("%q: value = %d, want %d", tc.data, s.Value(), tc.want)
		}
	}
}

func TestOpenRejectsMalformedAndOutOfRangeFiles(t *testing.T) {
	for _, data := range []string{
		"", "\n", "abc\n", "-1\n", "+1\n", "01\n", "1 \n", "1\n\n",
		"18446744073709551616\n", strings.Repeat("9", 21) + "\n",
	} {
		path := filepath.Join(t.TempDir(), "stats")
		if err := os.WriteFile(path, []byte(data), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := Open(path); err == nil {
			t.Fatalf("accepted malformed stats file %q", data)
		}
		after, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		if string(after) != data {
			t.Fatalf("malformed file was modified: %q", after)
		}
	}
}

func TestOpenRejectsSymlink(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "target")
	if err := os.WriteFile(target, []byte("1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dir, "stats")
	if err := os.Symlink(target, link); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	if _, err := Open(link); err == nil {
		t.Fatal("stats symlink was accepted")
	}
}

func TestOpenFailsForMissingDirectory(t *testing.T) {
	path := filepath.Join(t.TempDir(), "missing", "stats")
	if _, err := Open(path); err == nil {
		t.Fatal("expected missing parent directory to fail")
	}
}

func TestIncrementSaturatesAtMaxUint64(t *testing.T) {
	path := filepath.Join(t.TempDir(), "stats")
	start := strconv.FormatUint(math.MaxUint64-1, 10) + "\n"
	if err := os.WriteFile(path, []byte(start), 0o600); err != nil {
		t.Fatal(err)
	}
	s, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Increment(); err != nil {
		t.Fatal(err)
	}
	if s.Value() != math.MaxUint64 {
		t.Fatalf("value = %d, want max", s.Value())
	}
	if err := s.Increment(); err != nil {
		t.Fatal(err)
	}
	if s.Value() != math.MaxUint64 {
		t.Fatalf("value wrapped to %d", s.Value())
	}
	if data, err := os.ReadFile(path); err != nil || string(data) != strconv.FormatUint(math.MaxUint64, 10)+"\n" {
		t.Fatalf("saturated file = %q, err=%v", data, err)
	}
}

func TestIncrementFailureKeepsPreviousValue(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "stats")
	s, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.RemoveAll(dir); err != nil {
		t.Fatal(err)
	}
	if err := s.Increment(); err == nil {
		t.Fatal("expected persistence failure")
	}
	if s.Value() != 0 {
		t.Fatalf("value advanced after failed write: %d", s.Value())
	}
}

func TestConcurrentIncrementsAreSerialized(t *testing.T) {
	path := filepath.Join(t.TempDir(), "stats")
	s, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	const workers, perWorker = 8, 10
	var wg sync.WaitGroup
	errs := make(chan error, workers*perWorker)
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := 0; j < perWorker; j++ {
				if err := s.Increment(); err != nil {
					errs <- err
				}
			}
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatal(err)
	}
	want := uint64(workers * perWorker)
	if s.Value() != want {
		t.Fatalf("value = %d, want %d", s.Value(), want)
	}
	if data, err := os.ReadFile(path); err != nil || string(data) != strconv.FormatUint(want, 10)+"\n" {
		t.Fatalf("file = %q, err=%v", data, err)
	}
}
