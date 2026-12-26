// Package protocoltest independently verifies browser protocol vectors using
// only Go's standard library. It is intentionally separate from the relay code.
package protocoltest

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hkdf"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"os"
	"reflect"
	"testing"
)

type vectorFile struct {
	HostPrivateJWK struct {
		D string `json:"d"`
	} `json:"hostPrivateJWK"`
	GuestPrivateJWK struct {
		D string `json:"d"`
	} `json:"guestPrivateJWK"`
	HostPubRaw     string `json:"hostPubRaw"`
	GuestPubRaw    string `json:"guestPubRaw"`
	RoomID         string `json:"roomId"`
	TransportID    string `json:"transportId"`
	TranscriptHash string `json:"transcriptHash"`
	Sas            struct {
		Symbols []string `json:"symbols"`
		Digits  string   `json:"digits"`
	} `json:"sas"`
	HostAuthToken  string `json:"hostAuthToken"`
	GuestAuthToken string `json:"guestAuthToken"`
	Control        struct {
		Counter     int             `json:"counter"`
		Object      json.RawMessage `json:"object"`
		FrameLength int             `json:"frameLength"`
		FrameSHA256 string          `json:"frameSha256"`
		KeyInfo     string          `json:"keyInfo"`
	} `json:"control"`
	Data struct {
		FileID       uint32 `json:"fileId"`
		Epoch        uint32 `json:"epoch"`
		Counter      uint64 `json:"counter"`
		Kind         byte   `json:"kind"`
		PlaintextB64 string `json:"plaintextB64"`
		FrameLength  int    `json:"frameLength"`
		FrameSHA256  string `json:"frameSha256"`
		KeyInfo      string `json:"keyInfo"`
	} `json:"data"`
}

var sasSymbols = []string{
	"🍎", "🍊", "🍋", "🍉", "🍇", "🍓", "🍒", "🍑", "🥭", "🍍", "🥥", "🥝", "🍅", "🥑", "🥦", "🥕",
	"🌽", "🥔", "🍄", "🥬", "🐶", "🐱", "🐭", "🐹", "🐰", "🦊", "🐻", "🐼", "🐨", "🐯", "🦁", "🐮",
	"🐷", "🐸", "🐵", "🐔", "🐧", "🐦", "🐤", "🦆", "🚗", "🚕", "🚌", "🚑", "🚒", "🚜", "🛴", "🚲",
	"🚂", "🚁", "🚀", "🚤", "🚢", "🚦", "⚓", "⚽", "🏀", "🏈", "🎾", "🏐", "🎱", "🎸", "🎺", "🎲",
}

func mustB64(t *testing.T, s string) []byte {
	t.Helper()
	b, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func mustHex(t *testing.T, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func hkdf32(t *testing.T, secret, salt []byte, info string, n int) []byte {
	t.Helper()
	out, err := hkdf.Key(sha256.New, secret, salt, info, n)
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func TestProtocolVectorsWithGoStdlib(t *testing.T) {
	raw, err := os.ReadFile("../../web/tests/vectors/protocol-vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var v vectorFile
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}

	hostKey, err := ecdh.P256().NewPrivateKey(mustB64(t, v.HostPrivateJWK.D))
	if err != nil {
		t.Fatal(err)
	}
	guestKey, err := ecdh.P256().NewPrivateKey(mustB64(t, v.GuestPrivateJWK.D))
	if err != nil {
		t.Fatal(err)
	}
	hostPubVec := mustB64(t, v.HostPubRaw)
	guestPubVec := mustB64(t, v.GuestPubRaw)
	if !reflect.DeepEqual(hostKey.PublicKey().Bytes(), hostPubVec) {
		t.Fatal("host public key does not match private key")
	}
	if !reflect.DeepEqual(guestKey.PublicKey().Bytes(), guestPubVec) {
		t.Fatal("guest public key does not match private key")
	}
	guestPub, err := ecdh.P256().NewPublicKey(guestPubVec)
	if err != nil {
		t.Fatal(err)
	}
	shared, err := hostKey.ECDH(guestPub)
	if err != nil {
		t.Fatal(err)
	}
	// Symmetry check.
	sharedGuest, err := guestKey.ECDH(hostKey.PublicKey())
	if err != nil || !reflect.DeepEqual(shared, sharedGuest) {
		t.Fatal("ECDH shared secret mismatch")
	}

	room := []byte(v.RoomID)
	transcriptInput := make([]byte, 0, 128)
	transcriptInput = append(transcriptInput, []byte("p2pft/v1/transcript")...)
	transcriptInput = append(transcriptInput, 0)
	transcriptInput = binary.BigEndian.AppendUint16(transcriptInput, uint16(len(room)))
	transcriptInput = append(transcriptInput, room...)
	transcriptInput = binary.BigEndian.AppendUint16(transcriptInput, uint16(len(hostPubVec)))
	transcriptInput = append(transcriptInput, hostPubVec...)
	transcriptInput = binary.BigEndian.AppendUint16(transcriptInput, uint16(len(guestPubVec)))
	transcriptInput = append(transcriptInput, guestPubVec...)
	transcriptHash := sha256.Sum256(transcriptInput)
	if hex.EncodeToString(transcriptHash[:]) != v.TranscriptHash {
		t.Fatalf("transcript mismatch:\n got %x\nwant %s", transcriptHash, v.TranscriptHash)
	}

	// SAS formatting: first 5 bytes shifted right by 4 bits give 36 bits = 6 × 6-bit symbols.
	sasMaterial := hkdf32(t, shared, transcriptHash[:], "p2pft/v1/sas", 16)
	var emojiBits uint64
	for i := 0; i < 5; i++ {
		emojiBits = (emojiBits << 8) | uint64(sasMaterial[i])
	}
	emojiBits >>= 4
	symbols := make([]string, 6)
	for i := 5; i >= 0; i-- {
		symbols[5-i] = sasSymbols[(emojiBits>>uint(i*6))&63]
	}
	var digits uint64
	for i := 8; i < 16; i++ {
		digits = (digits << 8) | uint64(sasMaterial[i])
	}
	digitText := leftPad6(digits % 1000000)
	if !reflect.DeepEqual(symbols, v.Sas.Symbols) || digitText != v.Sas.Digits {
		t.Fatalf("SAS mismatch: got %v %s, want %v %s", symbols, digitText, v.Sas.Symbols, v.Sas.Digits)
	}

	transportID := mustB64(t, v.TransportID)
	authMessage := func(role string) []byte {
		msg := append([]byte("p2pft/v1/auth"), 0)
		msg = append(msg, role...)
		msg = append(msg, 0)
		msg = append(msg, transcriptHash[:]...)
		return append(msg, transportID...)
	}
	checkToken := func(info, role, wantHex string) {
		t.Helper()
		key := hkdf32(t, shared, transcriptHash[:], info, 32)
		mac := hmac.New(sha256.New, key)
		mac.Write(authMessage(role))
		if got := hex.EncodeToString(mac.Sum(nil)); got != wantHex {
			t.Fatalf("%s token mismatch:\n got %s\nwant %s", role, got, wantHex)
		}
	}
	checkToken("p2pft/v1/confirm-host", "h", v.HostAuthToken)
	checkToken("p2pft/v1/confirm-guest", "g", v.GuestAuthToken)

	// Control record: reconstruct the exact wire bytes the browser produced.
	ctrlKey := hkdf32(t, shared, transcriptHash[:], v.Control.KeyInfo, 32)
	var compact struct {
		T     string `json:"t"`
		Value int    `json:"value"`
		Text  string `json:"text"`
	}
	if err := json.Unmarshal(v.Control.Object, &compact); err != nil {
		t.Fatal(err)
	}
	jsonBytes, _ := json.Marshal(compact)
	const bucket = 256
	plain := make([]byte, bucket)
	binary.BigEndian.PutUint32(plain, uint32(len(jsonBytes)))
	copy(plain[4:], jsonBytes)
	header := make([]byte, 22)
	header[0] = 1
	header[1] = 1 // control
	binary.BigEndian.PutUint32(header[18:], bucket+16)
	binary.BigEndian.PutUint64(header[10:], uint64(v.Control.Counter))
	frame := sealRecord(t, ctrlKey, transcriptHash[:], header, plain)
	assertFrame(t, frame, v.Control.FrameLength, v.Control.FrameSHA256, 3)
	opened := openRecord(t, ctrlKey, transcriptHash[:], frame)
	if binary.BigEndian.Uint32(opened) != uint32(len(jsonBytes)) || !reflect.DeepEqual(opened[4:4+len(jsonBytes)], jsonBytes) {
		t.Fatal("control plaintext mismatch")
	}

	// Data record.
	dataKey := hkdf32(t, shared, transcriptHash[:], v.Data.KeyInfo, 32)
	dataPlain, err := base64.RawURLEncoding.DecodeString(v.Data.PlaintextB64)
	if err != nil {
		t.Fatal(err)
	}
	dataBlock := make([]byte, 16346)
	dataBlock[0] = v.Data.Kind
	binary.BigEndian.PutUint16(dataBlock[1:], uint16(len(dataPlain)))
	copy(dataBlock[3:], dataPlain)
	dheader := make([]byte, 22)
	dheader[0] = 1
	dheader[1] = 2 // data
	binary.BigEndian.PutUint32(dheader[2:], v.Data.FileID)
	binary.BigEndian.PutUint32(dheader[6:], v.Data.Epoch)
	binary.BigEndian.PutUint64(dheader[10:], v.Data.Counter)
	binary.BigEndian.PutUint32(dheader[18:], 16362)
	dframe := sealRecord(t, dataKey, transcriptHash[:], dheader, dataBlock)
	assertFrame(t, dframe, v.Data.FrameLength, v.Data.FrameSHA256, 5)
	dopened := openRecord(t, dataKey, transcriptHash[:], dframe)
	if dopened[0] != v.Data.Kind || binary.BigEndian.Uint16(dopened[1:]) != uint16(len(dataPlain)) || !reflect.DeepEqual(dopened[3:3+len(dataPlain)], dataPlain) {
		t.Fatal("data plaintext mismatch")
	}
}

func leftPad6(v uint64) string {
	var buf [6]byte
	for i := 5; i >= 0; i-- {
		buf[i] = byte('0' + v%10)
		v /= 10
	}
	return string(buf[:])
}

func sealRecord(t *testing.T, key, transcript, header, plaintext []byte) []byte {
	t.Helper()
	block, err := aes.NewCipher(key)
	if err != nil {
		t.Fatal(err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		t.Fatal(err)
	}
	nonce := make([]byte, 12)
	counter := binary.BigEndian.Uint64(header[10:18])
	binary.BigEndian.PutUint64(nonce[4:], counter)
	aad := append(append([]byte{}, header...), transcript...)
	ciphertext := gcm.Seal(nil, nonce, plaintext, aad)
	out := append(append([]byte{}, header...), ciphertext...)
	return out
}

func openRecord(t *testing.T, key, transcript, frame []byte) []byte {
	t.Helper()
	block, err := aes.NewCipher(key)
	if err != nil {
		t.Fatal(err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		t.Fatal(err)
	}
	nonce := make([]byte, 12)
	copy(nonce[4:], frame[10:18])
	aad := append(append([]byte{}, frame[:22]...), transcript...)
	plain, err := gcm.Open(nil, nonce, frame[22:], aad)
	if err != nil {
		t.Fatalf("frame authentication failed: %v", err)
	}
	return plain
}

func assertFrame(t *testing.T, frame []byte, length int, shaHex string, counter uint64) {
	t.Helper()
	if len(frame) != length {
		t.Fatalf("frame length %d, want %d", len(frame), length)
	}
	sum := sha256.Sum256(frame)
	if got := hex.EncodeToString(sum[:]); got != shaHex {
		t.Fatalf("frame digest %s, want %s", got, shaHex)
	}
	if binary.BigEndian.Uint64(frame[10:18]) != counter {
		t.Fatalf("counter mismatch in header")
	}
}
