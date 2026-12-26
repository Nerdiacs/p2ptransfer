// Package main derives the browser, iOS and Android icons from the source logo.
package main

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"math"
	"os"
	"path/filepath"
)

const (
	// Alpha below this threshold is treated as cropping noise.
	alphaThreshold = 8

	// A maskable icon's safe area is a circle with 80% of the canvas diameter.
	// Fitting a square artwork into that circle requires 0.8/sqrt(2).
	maskableFill = 0.56
)

// Maskable icons must be full-bleed squares. Every other output preserves the
// source alpha channel and only adds transparent spacing around the artwork.
var backgroundColor = color.NRGBA{R: 0x0a, G: 0x0d, B: 0x0b, A: 0xff}

type iconSpec struct {
	name           string
	size           int
	fill           float64
	fillBackground bool
}

var iconSpecs = []iconSpec{
	{name: "icon-192.png", size: 192, fill: 0.82},
	{name: "icon-512.png", size: 512, fill: 0.82},
	{name: "icon-maskable-192.png", size: 192, fill: maskableFill, fillBackground: true},
	{name: "icon-maskable-512.png", size: 512, fill: maskableFill, fillBackground: true},
	{name: "apple-touch-icon.png", size: 180, fill: 0.80},
}

var faviconSizes = []int{16, 32, 48}

const faviconFill = 0.88

func generate(sourcePath, outDir string) error {
	source, err := decodePNG(sourcePath)
	if err != nil {
		return err
	}
	crop, err := contentBounds(source)
	if err != nil {
		return fmt.Errorf("%s: %w", sourcePath, err)
	}
	content := image.NewNRGBA(image.Rect(0, 0, crop.Dx(), crop.Dy()))
	draw.Draw(content, content.Bounds(), source, crop.Min, draw.Src)

	if err := os.MkdirAll(outDir, 0o755); err != nil {
		return fmt.Errorf("create output directory: %w", err)
	}
	for _, spec := range iconSpecs {
		icon := renderIcon(content, spec.size, spec.fill, spec.fillBackground)
		if err := writePNG(filepath.Join(outDir, spec.name), icon); err != nil {
			return err
		}
	}

	frames := make([]icoFrame, 0, len(faviconSizes))
	for _, size := range faviconSizes {
		icon := renderIcon(content, size, faviconFill, false)
		data, err := encodePNG(icon)
		if err != nil {
			return fmt.Errorf("encode favicon %dx%d: %w", size, size, err)
		}
		frames = append(frames, icoFrame{size: size, data: data})
	}
	if err := os.WriteFile(filepath.Join(outDir, "favicon.ico"), encodeICO(frames), 0o644); err != nil {
		return fmt.Errorf("write favicon.ico: %w", err)
	}
	return nil
}

func decodePNG(path string) (image.Image, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, fmt.Errorf("open source logo: %w", err)
	}
	defer file.Close()
	img, err := png.Decode(file)
	if err != nil {
		return nil, fmt.Errorf("decode source PNG: %w", err)
	}
	return img, nil
}

// contentBounds returns the bounding box of pixels whose alpha is at least the
// cropping threshold. Fully transparent margins are otherwise ignored.
func contentBounds(img image.Image) (image.Rectangle, error) {
	bounds := img.Bounds()
	minX, minY := bounds.Max.X, bounds.Max.Y
	maxX, maxY := bounds.Min.X-1, bounds.Min.Y-1
	for y := bounds.Min.Y; y < bounds.Max.Y; y++ {
		for x := bounds.Min.X; x < bounds.Max.X; x++ {
			if color.NRGBAModel.Convert(img.At(x, y)).(color.NRGBA).A < alphaThreshold {
				continue
			}
			if x < minX {
				minX = x
			}
			if y < minY {
				minY = y
			}
			if x > maxX {
				maxX = x
			}
			if y > maxY {
				maxY = y
			}
		}
	}
	if maxX < minX || maxY < minY {
		return image.Rectangle{}, fmt.Errorf("source image has no visible pixels")
	}
	return image.Rect(minX, minY, maxX+1, maxY+1), nil
}

func renderIcon(content *image.NRGBA, size int, fill float64, fillBackground bool) *image.NRGBA {
	dst := image.NewNRGBA(image.Rect(0, 0, size, size))
	if fillBackground {
		draw.Draw(dst, dst.Bounds(), &image.Uniform{C: backgroundColor}, image.Point{}, draw.Src)
	}

	scale := math.Min(
		fill*float64(size)/float64(content.Bounds().Dx()),
		fill*float64(size)/float64(content.Bounds().Dy()),
	)
	width := max(1, int(math.Round(float64(content.Bounds().Dx())*scale)))
	height := max(1, int(math.Round(float64(content.Bounds().Dy())*scale)))
	scaled := resizeNRGBA(content, width, height)
	x := (size - width) / 2
	y := (size - height) / 2
	draw.Draw(dst, image.Rect(x, y, x+width, y+height), scaled, image.Point{}, draw.Over)
	return dst
}

type sample struct {
	index  int
	weight float64
}

// axisSamples computes a normalized area filter for downscaling and a linear
// filter for upscaling. Weights are cardinal (sum to one) for each output pixel.
func axisSamples(src, dst int) [][]sample {
	result := make([][]sample, dst)
	scale := float64(src) / float64(dst)
	for j := 0; j < dst; j++ {
		var weights []sample
		if scale >= 1 {
			lo := float64(j) * scale
			hi := lo + scale
			first := max(0, int(math.Floor(lo)))
			last := min(src, int(math.Ceil(hi)))
			for i := first; i < last; i++ {
				start := math.Max(lo, float64(i))
				end := math.Min(hi, float64(i+1))
				if end > start {
					weights = append(weights, sample{index: i, weight: (end - start) / scale})
				}
			}
		} else {
			center := (float64(j)+0.5)*scale - 0.5
			left := int(math.Floor(center))
			frac := center - float64(left)
			weights = append(weights,
				sample{index: clampIndex(left, src), weight: 1 - frac},
				sample{index: clampIndex(left+1, src), weight: frac},
			)
		}
		var total float64
		for _, weight := range weights {
			total += weight.weight
		}
		for i := range weights {
			weights[i].weight /= total
		}
		result[j] = weights
	}
	return result
}

func clampIndex(i, limit int) int {
	if i < 0 {
		return 0
	}
	if i >= limit {
		return limit - 1
	}
	return i
}

// resizeNRGBA resamples in premultiplied alpha so transparent edges do not
// pick up dark fringes. All arithmetic stays in floating point until the final
// unpremultiplied 8-bit output.
func resizeNRGBA(src *image.NRGBA, width, height int) *image.NRGBA {
	srcW, srcH := src.Bounds().Dx(), src.Bounds().Dy()
	premul := make([]float64, srcW*srcH*4)
	for y := 0; y < srcH; y++ {
		for x := 0; x < srcW; x++ {
			c := src.NRGBAAt(x, y)
			a := float64(c.A) / 255
			offset := (y*srcW + x) * 4
			premul[offset] = float64(c.R) * a
			premul[offset+1] = float64(c.G) * a
			premul[offset+2] = float64(c.B) * a
			premul[offset+3] = float64(c.A)
		}
	}

	xWeights := axisSamples(srcW, width)
	horizontal := make([]float64, width*srcH*4)
	for y := 0; y < srcH; y++ {
		for x := 0; x < width; x++ {
			var r, g, b, a float64
			for _, weight := range xWeights[x] {
				offset := (y*srcW + weight.index) * 4
				r += premul[offset] * weight.weight
				g += premul[offset+1] * weight.weight
				b += premul[offset+2] * weight.weight
				a += premul[offset+3] * weight.weight
			}
			offset := (y*width + x) * 4
			horizontal[offset] = r
			horizontal[offset+1] = g
			horizontal[offset+2] = b
			horizontal[offset+3] = a
		}
	}

	yWeights := axisSamples(srcH, height)
	dst := image.NewNRGBA(image.Rect(0, 0, width, height))
	for y := 0; y < height; y++ {
		for x := 0; x < width; x++ {
			var r, g, b, a float64
			for _, weight := range yWeights[y] {
				offset := (weight.index*width + x) * 4
				r += horizontal[offset] * weight.weight
				g += horizontal[offset+1] * weight.weight
				b += horizontal[offset+2] * weight.weight
				a += horizontal[offset+3] * weight.weight
			}
			if a < 0.5 {
				dst.SetNRGBA(x, y, color.NRGBA{})
				continue
			}
			alpha := clampByte(a)
			dst.SetNRGBA(x, y, color.NRGBA{
				R: clampByte(r * 255 / a),
				G: clampByte(g * 255 / a),
				B: clampByte(b * 255 / a),
				A: alpha,
			})
		}
	}
	return dst
}

func clampByte(v float64) uint8 {
	if v <= 0 {
		return 0
	}
	if v >= 255 {
		return 255
	}
	return uint8(math.Round(v))
}

func encodePNG(img *image.NRGBA) ([]byte, error) {
	var buf bytes.Buffer
	encoder := png.Encoder{CompressionLevel: png.BestCompression}
	if err := encoder.Encode(&buf, img); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func writePNG(path string, img *image.NRGBA) error {
	data, err := encodePNG(img)
	if err != nil {
		return fmt.Errorf("encode %s: %w", filepath.Base(path), err)
	}
	if err := os.WriteFile(path, data, 0o644); err != nil {
		return fmt.Errorf("write %s: %w", filepath.Base(path), err)
	}
	return nil
}

type icoFrame struct {
	size int
	data []byte
}

// encodeICO stores each frame as PNG (supported by Windows Vista and every
// current browser), which keeps the tiny sizes compact and lossless.
func encodeICO(frames []icoFrame) []byte {
	const headerSize = 6
	const entrySize = 16
	var buf bytes.Buffer
	_ = binary.Write(&buf, binary.LittleEndian, uint16(0))
	_ = binary.Write(&buf, binary.LittleEndian, uint16(1))
	_ = binary.Write(&buf, binary.LittleEndian, uint16(len(frames)))

	offset := uint32(headerSize + entrySize*len(frames))
	for _, frame := range frames {
		dimension := byte(frame.size)
		if frame.size >= 256 {
			dimension = 0
		}
		_ = binary.Write(&buf, binary.LittleEndian, dimension)
		_ = binary.Write(&buf, binary.LittleEndian, dimension)
		_ = binary.Write(&buf, binary.LittleEndian, byte(0))
		_ = binary.Write(&buf, binary.LittleEndian, byte(0))
		_ = binary.Write(&buf, binary.LittleEndian, uint16(1))
		_ = binary.Write(&buf, binary.LittleEndian, uint16(32))
		_ = binary.Write(&buf, binary.LittleEndian, uint32(len(frame.data)))
		_ = binary.Write(&buf, binary.LittleEndian, offset)
		offset += uint32(len(frame.data))
	}
	for _, frame := range frames {
		_, _ = buf.Write(frame.data)
	}
	return buf.Bytes()
}
