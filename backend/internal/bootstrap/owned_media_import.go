package bootstrap

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
)

type ImportedLocalModel struct {
	ResourceID string
	FileName   string
	MimeType   string
	Size       int64
	PublicURL  string
}

func (r *Runtime) ImportLocalModelFile(sourcePath string) (ImportedLocalModel, error) {
	if r == nil || r.service == nil {
		return ImportedLocalModel{}, errors.New("本地后端尚未就绪")
	}
	trimmed := strings.TrimSpace(sourcePath)
	if trimmed == "" {
		return ImportedLocalModel{}, errors.New("没有选择 3D 模型文件")
	}
	cleanPath := filepath.Clean(trimmed)
	ext := strings.ToLower(filepath.Ext(cleanPath))
	if ext != ".glb" && ext != ".gltf" {
		return ImportedLocalModel{}, errors.New("仅支持导入 .glb 或 .gltf 格式的 3D 模型")
	}
	file, err := os.Open(cleanPath)
	if err != nil {
		return ImportedLocalModel{}, errors.New("无法读取所选 3D 模型文件")
	}
	defer file.Close()
	stat, err := file.Stat()
	if err != nil {
		return ImportedLocalModel{}, errors.New("无法读取所选 3D 模型文件")
	}
	if stat.IsDir() {
		return ImportedLocalModel{}, errors.New("请选择 3D 模型文件而不是文件夹")
	}
	if !stat.Mode().IsRegular() {
		return ImportedLocalModel{}, errors.New("仅支持导入常规 3D 模型文件")
	}
	if stat.Size() <= 0 {
		return ImportedLocalModel{}, errors.New("所选 3D 模型文件为空")
	}
	owner, err := r.service.LocalWorkspaceOwner()
	if err != nil {
		return ImportedLocalModel{}, err
	}
	fileName := filepath.Base(cleanPath)
	resource, err := r.service.UploadResourceFile(owner.ID, fileName, stat.Size(), "file", 0, 0, 0, file)
	if err != nil {
		return ImportedLocalModel{}, err
	}
	mimeType := "model/gltf-binary"
	if ext == ".gltf" {
		mimeType = "model/gltf+json"
	}
	size := resource.Size
	if size <= 0 {
		size = stat.Size()
	}
	return ImportedLocalModel{
		ResourceID: resource.ID,
		FileName:   fileName,
		MimeType:   mimeType,
		Size:       size,
		PublicURL:  strings.TrimSpace(resource.PublicURL),
	}, nil
}
