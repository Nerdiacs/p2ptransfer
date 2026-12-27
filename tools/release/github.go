package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

const (
	githubAPIVersion = "2022-11-28"
	maxResponseBytes = 4 << 20
)

type apiClient struct {
	baseURL      string
	token        string
	owner        string
	repo         string
	http         *http.Client
	sleep        func(context.Context, time.Duration) error
	pollInterval time.Duration
	pollAttempts int
}

type apiError struct {
	Method  string
	Path    string
	Status  int
	Message string
}

func (e *apiError) Error() string {
	message := strings.TrimSpace(e.Message)
	if message == "" {
		message = http.StatusText(e.Status)
	}
	return fmt.Sprintf("GitHub API %s %s returned %d: %s", e.Method, e.Path, e.Status, message)
}

func isNotFound(err error) bool {
	var apiErr *apiError
	return errors.As(err, &apiErr) && apiErr.Status == http.StatusNotFound
}

type repository struct {
	FullName string `json:"full_name"`
	HTMLURL  string `json:"html_url"`
	Owner    struct {
		Login string `json:"login"`
		Type  string `json:"type"`
	} `json:"owner"`
}

type release struct {
	ID              int64  `json:"id"`
	TagName         string `json:"tag_name"`
	TargetCommitish string `json:"target_commitish"`
	Name            string `json:"name"`
	Body            string `json:"body"`
	Draft           bool   `json:"draft"`
	Prerelease      bool   `json:"prerelease"`
	HTMLURL         string `json:"html_url"`
}

type packageVersion struct {
	ID       int64  `json:"id"`
	Name     string `json:"name"`
	Metadata struct {
		Container struct {
			Tags []string `json:"tags"`
		} `json:"container"`
	} `json:"metadata"`
}

type tagRef struct {
	Ref    string `json:"ref"`
	Object struct {
		SHA  string `json:"sha"`
		Type string `json:"type"`
	} `json:"object"`
}

type generatedNotes struct {
	Name string `json:"name"`
	Body string `json:"body"`
}

func newAPIClient(baseURL, token, repositoryName string) (*apiClient, error) {
	owner, repo, err := splitRepository(repositoryName)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(token) == "" {
		return nil, errors.New("GitHub token is not available; expected GH_TOKEN or GITHUB_TOKEN")
	}
	base := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if base == "" {
		base = "https://api.github.com"
	}
	return &apiClient{
		baseURL:      base,
		token:        token,
		owner:        owner,
		repo:         repo,
		http:         &http.Client{Timeout: 45 * time.Second},
		sleep:        sleepContext,
		pollInterval: 2 * time.Second,
		pollAttempts: 30,
	}, nil
}

func splitRepository(value string) (string, string, error) {
	parts := strings.Split(value, "/")
	if len(parts) != 2 || parts[0] == "" || parts[1] == "" {
		return "", "", fmt.Errorf("GITHUB_REPOSITORY %q must have the form owner/repository", value)
	}
	return parts[0], parts[1], nil
}

func sleepContext(ctx context.Context, delay time.Duration) error {
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

func (c *apiClient) repoPath(suffix string) string {
	return "/repos/" + url.PathEscape(c.owner) + "/" + url.PathEscape(c.repo) + suffix
}

func packageAPIPath(owner, ownerType, packageName, suffix string) string {
	prefix := "/users/"
	if strings.EqualFold(ownerType, "Organization") {
		prefix = "/orgs/"
	}
	return prefix + url.PathEscape(owner) + "/packages/container/" + url.PathEscape(strings.ToLower(packageName)) + suffix
}

func (c *apiClient) repositoryMetadata(ctx context.Context) (repository, error) {
	var repo repository
	status, err := c.do(ctx, http.MethodGet, c.repoPath(""), nil, &repo)
	if err != nil {
		return repository{}, err
	}
	if status != http.StatusOK {
		return repository{}, fmt.Errorf("get repository metadata: unexpected status %d", status)
	}
	if repo.Owner.Login == "" || repo.Owner.Type == "" || repo.HTMLURL == "" {
		return repository{}, errors.New("get repository metadata: response is missing owner or URL")
	}
	return repo, nil
}

func (c *apiClient) do(ctx context.Context, method, path string, requestBody any, responseBody any) (int, error) {
	var payload []byte
	if requestBody != nil {
		var err error
		payload, err = json.Marshal(requestBody)
		if err != nil {
			return 0, fmt.Errorf("encode request for %s %s: %w", method, path, err)
		}
	}

	attempts := 1
	if method == http.MethodGet {
		attempts = 4
	}
	for attempt := 1; attempt <= attempts; attempt++ {
		req, err := http.NewRequestWithContext(ctx, method, c.baseURL+path, bytes.NewReader(payload))
		if err != nil {
			return 0, fmt.Errorf("build request for %s %s: %w", method, path, err)
		}
		req.Header.Set("Accept", "application/vnd.github+json")
		req.Header.Set("Authorization", "Bearer "+c.token)
		req.Header.Set("X-GitHub-Api-Version", githubAPIVersion)
		req.Header.Set("User-Agent", "p2ptransfer-release")
		if payload != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		response, err := c.http.Do(req)
		if err != nil {
			if attempt < attempts {
				if waitErr := c.sleep(ctx, time.Duration(attempt)*time.Second); waitErr != nil {
					return 0, waitErr
				}
				continue
			}
			return 0, fmt.Errorf("GitHub API %s %s: %w", method, path, err)
		}
		data, readErr := io.ReadAll(io.LimitReader(response.Body, maxResponseBytes))
		response.Body.Close()
		if readErr != nil {
			return response.StatusCode, fmt.Errorf("read GitHub API response for %s %s: %w", method, path, readErr)
		}
		if response.StatusCode >= 200 && response.StatusCode < 300 {
			if responseBody != nil && len(bytes.TrimSpace(data)) != 0 {
				if err := json.Unmarshal(data, responseBody); err != nil {
					return response.StatusCode, fmt.Errorf("decode GitHub API response for %s %s: %w", method, path, err)
				}
			}
			return response.StatusCode, nil
		}
		apiErr := &apiError{Method: method, Path: path, Status: response.StatusCode, Message: responseMessage(data, response.Status)}
		retryable := method == http.MethodGet && (response.StatusCode == http.StatusTooManyRequests || response.StatusCode >= 500)
		if retryable && attempt < attempts {
			delay := time.Duration(attempt) * time.Second
			if value, parseErr := strconv.Atoi(response.Header.Get("Retry-After")); parseErr == nil && value > 0 {
				delay = time.Duration(value) * time.Second
			}
			if waitErr := c.sleep(ctx, delay); waitErr != nil {
				return response.StatusCode, waitErr
			}
			continue
		}
		return response.StatusCode, apiErr
	}
	return 0, fmt.Errorf("GitHub API %s %s: request attempts exhausted", method, path)
}

func responseMessage(data []byte, status string) string {
	var payload struct {
		Message string `json:"message"`
	}
	if json.Unmarshal(data, &payload) == nil && strings.TrimSpace(payload.Message) != "" {
		return payload.Message
	}
	text := strings.TrimSpace(string(data))
	if len(text) > 300 {
		text = text[:300]
	}
	return text
}

func (c *apiClient) listReleases(ctx context.Context) ([]release, error) {
	releases := make([]release, 0)
	for page := 1; ; page++ {
		var batch []release
		path := c.repoPath("/releases?per_page=100&page=" + strconv.Itoa(page))
		if _, err := c.do(ctx, http.MethodGet, path, nil, &batch); err != nil {
			return nil, err
		}
		releases = append(releases, batch...)
		if len(batch) < 100 {
			return releases, nil
		}
	}
}

func (c *apiClient) listPackageVersions(ctx context.Context) ([]packageVersion, error) {
	repo, err := c.repositoryMetadata(ctx)
	if err != nil {
		return nil, err
	}
	versions := make([]packageVersion, 0)
	for page := 1; ; page++ {
		var batch []packageVersion
		path := packageAPIPath(repo.Owner.Login, repo.Owner.Type, c.repo, "/versions?per_page=100&page="+strconv.Itoa(page))
		_, err := c.do(ctx, http.MethodGet, path, nil, &batch)
		if isNotFound(err) {
			return nil, nil
		}
		if err != nil {
			return nil, err
		}
		versions = append(versions, batch...)
		if len(batch) < 100 {
			return versions, nil
		}
	}
}

func (c *apiClient) tagRef(ctx context.Context, tag string) (tagRef, bool, error) {
	var ref tagRef
	_, err := c.do(ctx, http.MethodGet, c.repoPath("/git/ref/tags/"+url.PathEscape(tag)), nil, &ref)
	if isNotFound(err) {
		return tagRef{}, false, nil
	}
	if err != nil {
		return tagRef{}, false, err
	}
	return ref, true, nil
}

func (c *apiClient) deleteTag(ctx context.Context, tag string) error {
	_, err := c.do(ctx, http.MethodDelete, c.repoPath("/git/refs/tags/"+url.PathEscape(tag)), nil, nil)
	if isNotFound(err) || isMissingReference(err) {
		return nil
	}
	return err
}

func isMissingReference(err error) bool {
	var apiErr *apiError
	if !errors.As(err, &apiErr) || apiErr.Status != http.StatusUnprocessableEntity {
		return false
	}
	return strings.Contains(strings.ToLower(apiErr.Message), "reference does not exist")
}

func (c *apiClient) generateReleaseNotes(ctx context.Context, tag, target string) (generatedNotes, error) {
	var notes generatedNotes
	_, err := c.do(ctx, http.MethodPost, c.repoPath("/releases/generate-notes"), map[string]any{
		"tag_name":         tag,
		"target_commitish": target,
	}, &notes)
	return notes, err
}

func (c *apiClient) createDraftRelease(ctx context.Context, tag, target, name, body string) (release, error) {
	var created release
	_, err := c.do(ctx, http.MethodPost, c.repoPath("/releases"), map[string]any{
		"tag_name":         tag,
		"target_commitish": target,
		"name":             name,
		"body":             body,
		"draft":            true,
		"prerelease":       false,
	}, &created)
	return created, err
}

func (c *apiClient) updateRelease(ctx context.Context, id int64, fields map[string]any) (release, error) {
	var updated release
	_, err := c.do(ctx, http.MethodPatch, c.repoPath("/releases/"+strconv.FormatInt(id, 10)), fields, &updated)
	return updated, err
}

func (c *apiClient) deleteRelease(ctx context.Context, id int64) error {
	_, err := c.do(ctx, http.MethodDelete, c.repoPath("/releases/"+strconv.FormatInt(id, 10)), nil, nil)
	if isNotFound(err) {
		return nil
	}
	return err
}

func (c *apiClient) deletePackageVersion(ctx context.Context, id int64) error {
	repo, err := c.repositoryMetadata(ctx)
	if err != nil {
		return err
	}
	_, err = c.do(ctx, http.MethodDelete, packageAPIPath(repo.Owner.Login, repo.Owner.Type, c.repo, "/versions/"+strconv.FormatInt(id, 10)), nil, nil)
	if isNotFound(err) {
		return nil
	}
	return err
}
