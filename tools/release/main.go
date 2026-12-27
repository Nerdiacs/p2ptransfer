package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"regexp"
	"sort"
	"strings"
	"syscall"
)

var digestPattern = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, os.Args[1:], os.Environ()); err != nil {
		fmt.Fprintln(os.Stderr, "release:", err)
		os.Exit(1)
	}
}

func run(ctx context.Context, args, environment []string) error {
	if len(args) == 0 {
		return errors.New("usage: p2ptransfer-release <gate|draft|publish|prune> [flags]")
	}
	env := environmentMap(environment)
	command := args[0]
	flags := flag.NewFlagSet(command, flag.ContinueOnError)
	flags.SetOutput(os.Stderr)
	versionFile := flags.String("version-file", valueOrDefault(env["VERSION_FILE"], "VERSION"), "release version file")
	var digest string
	if command == "publish" {
		flags.StringVar(&digest, "digest", "", "pushed image manifest digest")
	}
	if err := flags.Parse(args[1:]); err != nil {
		return err
	}
	if flags.NArg() != 0 {
		return fmt.Errorf("%s: unexpected arguments %q", command, flags.Args())
	}

	client, err := newAPIClient(env["GITHUB_API_URL"], firstNonEmpty(env["GH_TOKEN"], env["GITHUB_TOKEN"]), env["GITHUB_REPOSITORY"])
	if err != nil {
		return err
	}
	version, err := readVersionFile(*versionFile)
	if err != nil {
		return err
	}
	sha := strings.TrimSpace(env["GITHUB_SHA"])
	if sha == "" {
		return errors.New("GITHUB_SHA is required")
	}

	switch command {
	case "gate":
		decision, err := gate(ctx, client, version, sha)
		if err != nil {
			return err
		}
		if output := env["GITHUB_OUTPUT"]; output != "" {
			if err := appendOutputs(output, decision.Outputs()); err != nil {
				return err
			}
		}
		fmt.Printf("release %s: action=%s image_exists=%t latest_ok=%t release_state=%s\n",
			version, decision.Action, decision.ImageExists, decision.LatestOK, decision.ReleaseState)
		return nil
	case "draft":
		return ensureDraft(ctx, client, version, sha)
	case "publish":
		if !digestPattern.MatchString(digest) {
			return fmt.Errorf("digest %q must be sha256 followed by 64 lowercase hexadecimal characters", digest)
		}
		return publishRelease(ctx, client, version, sha, digest)
	case "prune":
		return prune(ctx, client)
	default:
		return fmt.Errorf("unknown command %q", command)
	}
}

func gate(ctx context.Context, client *apiClient, version Version, sha string) (Decision, error) {
	repo, err := client.repositoryMetadata(ctx)
	if err != nil {
		return Decision{}, err
	}
	releases, err := client.listReleases(ctx)
	if err != nil {
		return Decision{}, err
	}
	versions, err := client.listPackageVersions(ctx)
	if err != nil {
		return Decision{}, err
	}
	ref, refExists, err := client.tagRef(ctx, version.Tag())
	if err != nil {
		return Decision{}, err
	}
	image := imageName(repo.Owner.Login, strings.TrimPrefix(repo.FullName, repo.Owner.Login+"/"))
	return decideRelease(version, sha, releases, versions, ref, refExists, image)
}

func ensureDraft(ctx context.Context, client *apiClient, version Version, sha string) error {
	releases, err := client.listReleases(ctx)
	if err != nil {
		return err
	}
	existing := findReleaseByTag(releases, version.Tag())
	if existing != nil {
		if !managedMarkerPresent(existing.Body) {
			return fmt.Errorf("release %s exists without the managed-release marker", version.Tag())
		}
		if existing.Draft {
			if existing.TargetCommitish != sha {
				return fmt.Errorf("draft release %s targets %s, not %s", version.Tag(), existing.TargetCommitish, sha)
			}
		}
		return nil
	}
	_, refExists, err := client.tagRef(ctx, version.Tag())
	if err != nil {
		return err
	}
	if refExists {
		return fmt.Errorf("tag %s already exists without a managed release", version.Tag())
	}

	name := "P2PTransfer " + version.String()
	notes := ""
	generated, err := client.generateReleaseNotes(ctx, version.Tag(), sha)
	if err == nil {
		if strings.TrimSpace(generated.Name) != "" {
			name = strings.TrimSpace(generated.Name)
		}
		notes = strings.TrimSpace(generated.Body)
	} else {
		fmt.Fprintf(os.Stderr, "release: generated notes unavailable, using a minimal body: %v\n", err)
	}
	if notes == "" {
		notes = "Release " + version.String() + "."
	}
	body := notes + "\n\n" + releaseMarker + "\n"
	created, err := client.createDraftRelease(ctx, version.Tag(), sha, name, body)
	if err != nil {
		return err
	}
	if !created.Draft || created.TagName != version.Tag() || created.TargetCommitish != sha {
		return errors.New("GitHub API created a draft with unexpected release metadata")
	}
	fmt.Printf("created draft release %s (id %d)\n", version.Tag(), created.ID)
	return nil
}

func publishRelease(ctx context.Context, client *apiClient, version Version, sha, digest string) error {
	repo, err := client.repositoryMetadata(ctx)
	if err != nil {
		return err
	}
	releases, err := client.listReleases(ctx)
	if err != nil {
		return err
	}
	draft := findReleaseByTag(releases, version.Tag())
	if draft == nil {
		return fmt.Errorf("no draft release exists for %s; run the draft step first", version.Tag())
	}
	if !managedMarkerPresent(draft.Body) {
		return fmt.Errorf("release %s was not created by this release workflow", version.Tag())
	}

	var imageVersion *packageVersion
	for attempt := 0; attempt < client.pollAttempts; attempt++ {
		versions, listErr := client.listPackageVersions(ctx)
		if listErr != nil {
			return listErr
		}
		imageVersion, err = findPackageVersionByTag(versions, version.String())
		if err != nil {
			return err
		}
		if imageVersion != nil {
			break
		}
		if attempt+1 < client.pollAttempts {
			if waitErr := client.sleep(ctx, client.pollInterval); waitErr != nil {
				return waitErr
			}
		}
	}
	if imageVersion == nil {
		return fmt.Errorf("container image tag %s is not present in GHCR", version.String())
	}
	if taggedDigest := packageVersionDigest(*imageVersion); taggedDigest != "" && taggedDigest != digest {
		return fmt.Errorf("container image tag %s resolves to %s, not the verified digest %s", version.String(), taggedDigest, digest)
	}

	if !draft.Draft {
		return nil
	}
	if draft.TargetCommitish != sha {
		return fmt.Errorf("draft release %s targets %s, not %s", version.Tag(), draft.TargetCommitish, sha)
	}
	highest, hasHighest := publishedHighest(releases)
	if hasHighest && version.Compare(highest) < 0 {
		return fmt.Errorf("a newer release %s is already published; refusing to publish %s", highest, version.Tag())
	}

	notes := draftNotes(draft.Body)
	image := imageName(repo.Owner.Login, strings.TrimPrefix(repo.FullName, repo.Owner.Login+"/"))
	source := strings.TrimRight(repo.HTMLURL, "/") + "/commit/" + sha
	body := notes + "\n\n## Container image\n\n" +
		"- Tag: `" + image + ":" + version.String() + "`\n" +
		"- Digest: `" + image + "@" + digest + "`\n" +
		"- Source: [`" + shortSHA(sha) + "`](" + source + ")\n\n" +
		releaseMarker + "\n"
	updated, err := client.updateRelease(ctx, draft.ID, map[string]any{
		"name":        draft.Name,
		"body":        body,
		"draft":       false,
		"prerelease":  false,
		"make_latest": "true",
	})
	if err != nil {
		return err
	}
	if updated.Draft || updated.TagName != version.Tag() {
		return errors.New("GitHub API returned unexpected metadata after publishing the release")
	}
	fmt.Printf("published release %s\n", version.Tag())
	return nil
}

func draftNotes(body string) string {
	notes, _, found := strings.Cut(strings.TrimSpace(body), "\n\n"+releaseMarker)
	if !found {
		return "Release."
	}
	notes = strings.TrimSpace(notes)
	if notes == "" {
		return "Release."
	}
	return notes
}

func shortSHA(sha string) string {
	if len(sha) > 12 {
		return sha[:12]
	}
	return sha
}

func prune(ctx context.Context, client *apiClient) error {
	releases, err := client.listReleases(ctx)
	if err != nil {
		return err
	}

	var newest Version
	foundNewest := false
	for _, item := range releases {
		if item.Draft || !managedRelease(item) {
			continue
		}
		version, _ := parseTag(item.TagName)
		if !foundNewest || version.Compare(newest) > 0 {
			newest = version
			foundNewest = true
		}
	}
	if !foundNewest {
		return nil
	}

	var versions []packageVersion
	latestVerified := false
	for attempt := 0; attempt < client.pollAttempts; attempt++ {
		versions, err = client.listPackageVersions(ctx)
		if err != nil {
			return err
		}
		newestImage, findErr := findPackageVersionByTag(versions, newest.String())
		if findErr != nil {
			return findErr
		}
		latestImage, findErr := findPackageVersionByTag(versions, "latest")
		if findErr != nil {
			return findErr
		}
		if newestImage != nil && latestImage != nil && newestImage.ID == latestImage.ID {
			latestVerified = true
			break
		}
		if attempt+1 < client.pollAttempts {
			if waitErr := client.sleep(ctx, client.pollInterval); waitErr != nil {
				return waitErr
			}
		}
	}
	if !latestVerified {
		return fmt.Errorf("latest does not resolve to the newest managed release image %s; refusing to prune", newest)
	}

	plan, err := planRetention(releases, versions, retentionKeep)
	if err != nil {
		return err
	}
	failedVersions := make(map[Version]bool)
	var failures []error
	for _, item := range plan.Releases {
		version, _ := parseTag(item.TagName)
		if !item.Draft {
			if err := client.deleteTag(ctx, version.Tag()); err != nil {
				failures = append(failures, fmt.Errorf("delete tag %s: %w", version.Tag(), err))
				failedVersions[version] = true
				continue
			}
		}
		if err := client.deleteRelease(ctx, item.ID); err != nil {
			failures = append(failures, fmt.Errorf("delete release %s: %w", version.Tag(), err))
			failedVersions[version] = true
			continue
		}
		fmt.Printf("deleted release %s\n", version.Tag())
	}

	for _, item := range plan.PackageVersions {
		skip := false
		for _, tag := range item.Metadata.Container.Tags {
			if tag == "latest" {
				skip = true
				break
			}
			version, parseErr := parseVersion(tag)
			if parseErr != nil || failedVersions[version] {
				skip = true
				break
			}
		}
		if skip {
			continue
		}
		if err := client.deletePackageVersion(ctx, item.ID); err != nil {
			failures = append(failures, fmt.Errorf("delete package version %d (%s): %w", item.ID, strings.Join(item.Metadata.Container.Tags, ","), err))
			continue
		}
		fmt.Printf("deleted container image %s\n", strings.Join(item.Metadata.Container.Tags, ", "))
	}
	if len(failures) > 0 {
		return errors.Join(failures...)
	}
	fmt.Printf("retention keeps %s\n", strings.Join(plan.Keep, ", "))
	return nil
}

func appendOutputs(path string, values map[string]string) error {
	file, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return fmt.Errorf("open GITHUB_OUTPUT: %w", err)
	}
	defer file.Close()
	keys := make([]string, 0, len(values))
	for key := range values {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	for _, key := range keys {
		value := values[key]
		if strings.ContainsAny(value, "\r\n") {
			return fmt.Errorf("output %s contains a newline", key)
		}
		if _, err := fmt.Fprintf(file, "%s=%s\n", key, value); err != nil {
			return fmt.Errorf("write GITHUB_OUTPUT: %w", err)
		}
	}
	return nil
}

func environmentMap(environment []string) map[string]string {
	result := make(map[string]string, len(environment))
	for _, entry := range environment {
		key, value, found := strings.Cut(entry, "=")
		if found {
			result[key] = value
		}
	}
	return result
}

func valueOrDefault(value, fallback string) string {
	if strings.TrimSpace(value) == "" {
		return fallback
	}
	return value
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if strings.TrimSpace(value) != "" {
			return value
		}
	}
	return ""
}
