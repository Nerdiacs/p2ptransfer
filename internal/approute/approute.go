// Package approute defines the receiver-page URL path shared by the HTTP
// server and development wrapper.
package approute

import "strings"

const ReceivePrefix = "/receive/"

// ReceiverRoom returns the room segment from a receiver path.
func ReceiverRoom(path string) (string, bool) {
	rest, ok := strings.CutPrefix(path, ReceivePrefix)
	if !ok || rest == "" || len(rest) > 64 || strings.Contains(rest, "/") {
		return "", false
	}
	return rest, true
}
