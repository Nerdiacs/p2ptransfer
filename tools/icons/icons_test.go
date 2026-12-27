package main

import (
	"bytes"
	"encoding/binary"
	"image"
	"image/color"
	"image/png"
	"os"
	"path/filepath"
	"testing"
)

func TestCommittedIconsMatchSourceLogo(t *testing.T) {
	t.Parallel()
	source := filepath.Join("..", "..", "assets", "logo_fullsize.png")
	if _, err := os.Stat(source); os.IsNotExist(err) {
		t.Skip("icon source is outside this module checkout")
	} else if err != nil {
		t.Fatal(err)
	}
	expectedDir := filepath.Join("..", "..", "web", "static", "pwa")
	generatedDir := t.TempDir()
	if err := generate(source, generatedDir); err != nil {
		t.Fatal(err)
	}
	names := []string{"favicon.ico"}
	for _, spec := range iconSpecs {
		names = append(names, spec.name)
	}
	for _, name := range names {
		want, err := os.ReadFile(filepath.Join(expectedDir, name))
		if err != nil {
			t.Fatalf("read committed %s: %v", name, err)
		}
		got, err := os.ReadFile(filepath.Join(generatedDir, name))
		if err != nil {
			t.Fatalf("read generated %s: %v", name, err)
		}
		if !bytes.Equal(got, want) {
			t.Errorf("%s is stale; run make icons", name)
		}
	}
}

func TestContentBoundsIgnoresTransparentMargins(t *testing.T) {
	t.Parallel()
	img := image.NewNRGBA(image.Rect(0, 0, 8, 6))
	for y := 2; y < 5; y++ {
		for x := 3; x < 7; x++ {
			img.SetNRGBA(x, y, color.NRGBA{R: 255, A: 255})
		}
	}
	// An almost invisible pixel must not expand the crop.
	img.SetNRGBA(0, 0, color.NRGBA{R: 255, A: 2})
	got, err := contentBounds(img)
	if err != nil {
		t.Fatal(err)
	}
	want := image.Rect(3, 2, 7, 5)
	if got != want {
		t.Fatalf("contentBounds() = %v, want %v", got, want)
	}
}

func TestContentBoundsRejectsEmptyImage(t *testing.T) {
	t.Parallel()
	img := image.NewNRGBA(image.Rect(0, 0, 4, 4))
	if _, err := contentBounds(img); err == nil {
		t.Fatal("expected an error for a fully transparent image")
	}
}

func TestAxisSamplesStayInBounds(t *testing.T) {
	t.Parallel()
	for _, src := range []int{1, 2, 17, 1582, 2048} {
		for _, dst := range []int{1, 3, 16, 48, 157, 512} {
			for j, samples := range axisSamples(src, dst) {
				var total float64
				for _, sample := range samples {
					if sample.index < 0 || sample.index >= src {
						t.Fatalf("axisSamples(%d,%d)[%d] index %d out of range", src, dst, j, sample.index)
					}
					total += sample.weight
				}
				if total < 0.999999 || total > 1.000001 {
					t.Fatalf("axisSamples(%d,%d)[%d] weights sum to %f", src, dst, j, total)
				}
			}
		}
	}
}

func TestResizePreservesPremultipliedEdges(t *testing.T) {
	t.Parallel()
	src := image.NewRGBA(image.Rect(0, 0, 2, 1))
	src.SetRGBA(0, 0, color.RGBA{R: 255, G: 255, B: 255, A: 255})
	dst := resizeRGBA(src, 4, 1)
	left := dst.NRGBAAt(1, 0)
	right := dst.NRGBAAt(2, 0)
	if left.A == 0 || left.R != 255 {
		t.Fatalf("opaque side lost coverage: %+v", left)
	}
	if right.R < 250 {
		t.Fatalf("transparent edge darkened: %+v", right)
	}
	if left.A <= right.A {
		t.Fatalf("alpha did not fall across the edge: left=%d right=%d", left.A, right.A)
	}
}

func TestGenerateWritesCompleteIconSet(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	sourcePath := filepath.Join(dir, "logo.png")
	source := image.NewNRGBA(image.Rect(0, 0, 32, 32))
	for y := 8; y < 24; y++ {
		for x := 8; x < 24; x++ {
			source.SetNRGBA(x, y, color.NRGBA{R: 205, G: 242, B: 76, A: 255})
		}
	}
	file, err := os.Create(sourcePath)
	if err != nil {
		t.Fatal(err)
	}
	if err := png.Encode(file, source); err != nil {
		t.Fatal(err)
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}

	outDir := filepath.Join(dir, "out")
	if err := generate(sourcePath, outDir); err != nil {
		t.Fatal(err)
	}

	for _, spec := range iconSpecs {
		data, err := os.ReadFile(filepath.Join(outDir, spec.name))
		if err != nil {
			t.Fatalf("%s: %v", spec.name, err)
		}
		img, err := png.Decode(bytes.NewReader(data))
		if err != nil {
			t.Fatalf("%s: %v", spec.name, err)
		}
		if img.Bounds().Dx() != spec.size || img.Bounds().Dy() != spec.size {
			t.Errorf("%s size = %v, want %d", spec.name, img.Bounds().Size(), spec.size)
		}
		corner := color.NRGBAModel.Convert(img.At(0, 0)).(color.NRGBA)
		if spec.fillBackground {
			if corner.A != 255 {
				t.Errorf("%s corner alpha = %d, want opaque", spec.name, corner.A)
			}
			if corner != backgroundColor {
				t.Errorf("%s corner = %+v, want background %+v", spec.name, corner, backgroundColor)
			}
		} else if corner.A != 0 {
			t.Errorf("%s corner alpha = %d, want transparent", spec.name, corner.A)
		}
		if spec.fillBackground && spec.size > 0 && spec.fill == maskableFill {
			center := float64(spec.size) / 2
			limit := 0.41 * float64(spec.size)
			for y := 0; y < spec.size; y++ {
				for x := 0; x < spec.size; x++ {
					pixel := color.NRGBAModel.Convert(img.At(x, y)).(color.NRGBA)
					if pixel == backgroundColor {
						continue
					}
					dx := float64(x) + 0.5 - center
					dy := float64(y) + 0.5 - center
					if dx*dx+dy*dy > limit*limit {
						t.Fatalf("%s has visible content at (%d,%d) outside the maskable safe circle", spec.name, x, y)
					}
				}
			}
		}
	}

	icoData, err := os.ReadFile(filepath.Join(outDir, "favicon.ico"))
	if err != nil {
		t.Fatal(err)
	}
	frames := decodeICO(t, icoData)
	if len(frames) != len(faviconSizes) {
		t.Fatalf("favicon frames = %d, want %d", len(frames), len(faviconSizes))
	}
	for i, size := range faviconSizes {
		img, err := png.Decode(bytes.NewReader(frames[i]))
		if err != nil {
			t.Fatalf("favicon frame %d: %v", i, err)
		}
		if img.Bounds().Dx() != size || img.Bounds().Dy() != size {
			t.Errorf("favicon frame %d size = %v, want %d", i, img.Bounds().Size(), size)
		}
	}
}

func decodeICO(t *testing.T, data []byte) [][]byte {
	t.Helper()
	if len(data) < 6 {
		t.Fatal("ICO is too short")
	}
	if got := binary.LittleEndian.Uint16(data[0:2]); got != 0 {
		t.Fatalf("ICO reserved = %d", got)
	}
	if got := binary.LittleEndian.Uint16(data[2:4]); got != 1 {
		t.Fatalf("ICO type = %d", got)
	}
	count := int(binary.LittleEndian.Uint16(data[4:6]))
	frames := make([][]byte, 0, count)
	for i := 0; i < count; i++ {
		entry := data[6+i*16 : 6+(i+1)*16]
		size := int(binary.LittleEndian.Uint32(entry[8:12]))
		offset := int(binary.LittleEndian.Uint32(entry[12:16]))
		if offset+size > len(data) {
			t.Fatalf("ICO frame %d exceeds file bounds", i)
		}
		frames = append(frames, data[offset:offset+size])
	}
	return frames
}
