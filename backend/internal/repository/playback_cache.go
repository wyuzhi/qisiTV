package repository

import "infinite-canvas/backend/internal/model"

func (r *Repository) PlaybackCopiesForUser(userID string) ([]model.Resource, error) {
	var rows []model.Resource
	err := r.db.Where("user_id = ? AND provider = ? AND status = ? AND playback_status IN ?", userID, "local", model.ResourceStatusReady, []string{model.PlaybackStatusReady, model.PlaybackStatusFailed}).Find(&rows).Error
	return rows, err
}

func (r *Repository) ResetPlaybackCopy(userID, id, objectKey string) error {
	return r.db.Model(&model.Resource{}).Where("user_id = ? AND id = ? AND status = ? AND playback_object_key = ? AND playback_status IN ?", userID, id, model.ResourceStatusReady, objectKey, []string{model.PlaybackStatusReady, model.PlaybackStatusFailed}).Updates(map[string]any{"playback_status": model.PlaybackStatusNone, "playback_object_key": "", "playback_error": ""}).Error
}

// ExistingResourceIDs returns the subset of ids that currently exist as rows in
// the resources table (across any user or status), so orphan sweeps never touch
// live or in-flight resources.
func (r *Repository) ExistingResourceIDs(ids []string) (map[string]bool, error) {
	result := make(map[string]bool)
	if len(ids) == 0 || !r.db.Migrator().HasTable(&model.Resource{}) {
		return result, nil
	}
	const chunkSize = 400
	for start := 0; start < len(ids); start += chunkSize {
		end := min(start+chunkSize, len(ids))
		var found []string
		if err := r.db.Table("resources").Where("id IN ?", ids[start:end]).Pluck("id", &found).Error; err != nil {
			return nil, err
		}
		for _, id := range found {
			result[id] = true
		}
	}
	return result, nil
}
