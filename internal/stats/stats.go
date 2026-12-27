// Package stats stores one aggregate completed-transfer counter.
//
// The file contains only a canonical decimal unsigned integer followed by a
// newline. No identifiers, timestamps, file facts, or per-event records are
// stored. Increments saturate at math.MaxUint64 and never wrap.
package stats

import (
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
)

const (
	maxDigits    = 20
	maxFileBytes = maxDigits + 1
)

// Store is a concurrency-safe persisted counter. A nil Store is disabled and
// performs no I/O.
type Store struct {
	mu    sync.Mutex
	path  string
	value uint64
}

// Open reads an existing counter file or creates a zero-valued one. An empty
// path returns a disabled nil store. Malformed or unreadable configured files
// fail instead of silently resetting the count.
func Open(path string) (*Store, error) {
	if path == "" {
		return nil, nil
	}
	s := &Store{path: path}
	if info, err := os.Lstat(path); err == nil && (info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular()) {
		return nil, fmt.Errorf("stats path is not a regular file")
	}
	data, err := readBounded(path)
	switch {
	case err == nil:
		n, err := parse(data)
		if err != nil {
			return nil, fmt.Errorf("parse stats file: %w", err)
		}
		s.value = n
		return s, nil
	case errors.Is(err, os.ErrNotExist):
		if err := s.persist(0); err != nil {
			return nil, fmt.Errorf("initialize stats file: %w", err)
		}
		return s, nil
	default:
		return nil, fmt.Errorf("read stats file: %w", err)
	}
}

func readBounded(path string) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, maxFileBytes+1))
	if err != nil {
		return nil, err
	}
	if len(data) > maxFileBytes {
		return nil, errors.New("stats file is too large")
	}
	return data, nil
}

func parse(data []byte) (uint64, error) {
	raw := strings.TrimSuffix(string(data), "\n")
	if raw == "" || len(raw) > maxDigits {
		return 0, errors.New("invalid counter value")
	}
	if len(raw) > 1 && raw[0] == '0' {
		return 0, errors.New("invalid counter value")
	}
	for i := 0; i < len(raw); i++ {
		if raw[i] < '0' || raw[i] > '9' {
			return 0, errors.New("invalid counter value")
		}
	}
	n, err := strconv.ParseUint(raw, 10, 64)
	if err != nil {
		return 0, errors.New("counter value out of range")
	}
	return n, nil
}

// Value returns the current completed count.
func (s *Store) Value() uint64 {
	if s == nil {
		return 0
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.value
}

// Increment adds one completed transfer, saturating at math.MaxUint64. The
// in-memory count advances only after the new value is durably replaced.
func (s *Store) Increment() error {
	if s == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.value == math.MaxUint64 {
		return nil
	}
	next := s.value + 1
	if err := s.persist(next); err != nil {
		return err
	}
	s.value = next
	return nil
}

func (s *Store) persist(n uint64) error {
	dir := filepath.Dir(s.path)
	tmp, err := os.CreateTemp(dir, ".p2ptransfer-stats-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanup := func() {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
	}
	if err := tmp.Chmod(0o600); err != nil {
		cleanup()
		return err
	}
	if _, err := tmp.WriteString(strconv.FormatUint(n, 10) + "\n"); err != nil {
		cleanup()
		return err
	}
	if err := tmp.Sync(); err != nil {
		cleanup()
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	if err := os.Rename(tmpName, s.path); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	// Best effort directory sync for rename durability; unsupported filesystems
	// still have the atomically replaced file.
	if d, err := os.Open(dir); err == nil {
		_ = d.Sync()
		_ = d.Close()
	}
	return nil
}
