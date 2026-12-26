// Command icons derives favicon, app, Apple touch and maskable Android icons
// from assets/logo_fullsize.png. Generated files are build inputs; never edit
// them by hand.
package main

import (
	"flag"
	"fmt"
	"os"
)

func main() {
	source := flag.String("src", "", "source logo PNG (for example assets/logo_fullsize.png)")
	outDir := flag.String("out", "", "output directory (for example web/static/pwa)")
	flag.Parse()

	if *source == "" || *outDir == "" {
		fmt.Fprintln(os.Stderr, "icons: -src and -out are required")
		os.Exit(2)
	}
	if err := generate(*source, *outDir); err != nil {
		fmt.Fprintf(os.Stderr, "icons: %v\n", err)
		os.Exit(1)
	}
	fmt.Printf("icons: derived PWA assets from %s into %s\n", *source, *outDir)
}
