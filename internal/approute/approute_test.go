package approute

import (
	"strings"
	"testing"
)

func TestReceiverRoom(t *testing.T) {
	t.Parallel()
	valid := []string{"A", "AAAAAAAAAAAAAAAAAAAAAA", strings.Repeat("a", 64)}
	for _, room := range valid {
		if got, ok := ReceiverRoom(ReceivePrefix + room); !ok || got != room {
			t.Errorf("ReceiverRoom(%q) = %q, %v", ReceivePrefix+room, got, ok)
		}
	}
	invalid := []string{"/receive/", "/receive/a/b", "/receive/" + strings.Repeat("a", 65), "/t/a", "/", "/send"}
	for _, path := range invalid {
		if room, ok := ReceiverRoom(path); ok || room != "" {
			t.Errorf("ReceiverRoom(%q) = %q, %v; want rejected", path, room, ok)
		}
	}
}
