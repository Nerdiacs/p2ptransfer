package signaling

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"
	"time"
)

// ticketPayload is signed by the server and only authorizes guest signaling
// resume for an accepted client slot while its host room stays live. It never
// authorizes access to file data and cannot recreate deleted room state.
type ticketPayload struct {
	SID  string `json:"sid"`
	Role string `json:"role"`
	Exp  int64  `json:"exp"`
}

func issueTicket(secret []byte, sid, role string, exp time.Time) (string, error) {
	payload, err := json.Marshal(ticketPayload{SID: sid, Role: role, Exp: exp.Unix()})
	if err != nil {
		return "", err
	}
	body := base64.RawURLEncoding.EncodeToString(payload)
	mac := hmac.New(sha256.New, secret)
	mac.Write([]byte(body))
	return body + "." + base64.RawURLEncoding.EncodeToString(mac.Sum(nil)), nil
}

func verifyTicket(secret []byte, raw string, now time.Time) (ticketPayload, error) {
	var p ticketPayload
	if len(raw) == 0 || len(raw) > 512 {
		return p, errors.New("invalid ticket")
	}
	body, sigRaw, ok := strings.Cut(raw, ".")
	if !ok || strings.Contains(sigRaw, ".") {
		return p, errors.New("invalid ticket")
	}
	sig, err := base64.RawURLEncoding.DecodeString(sigRaw)
	if err != nil || len(sig) != sha256.Size {
		return p, errors.New("invalid ticket")
	}
	mac := hmac.New(sha256.New, secret)
	mac.Write([]byte(body))
	if !hmac.Equal(sig, mac.Sum(nil)) {
		return p, errors.New("invalid ticket")
	}
	payload, err := base64.RawURLEncoding.DecodeString(body)
	if err != nil {
		return p, errors.New("invalid ticket")
	}
	dec := json.NewDecoder(strings.NewReader(string(payload)))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&p); err != nil || dec.More() {
		return ticketPayload{}, errors.New("invalid ticket")
	}
	if p.Role != "g" || !validID(p.SID) || p.Exp <= now.Unix() {
		return ticketPayload{}, errors.New("invalid ticket")
	}
	p.SID = strings.Clone(p.SID)
	return p, nil
}
