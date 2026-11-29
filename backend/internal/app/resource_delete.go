package app

func (s *Service) deleteUserAssetWithResources(u, aid string, status ...string) error {
	return s.resourceDomain().DeleteUserAssetWithResources(u, aid, status...)
}
