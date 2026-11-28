package app

import (
	"qisitv/backend/internal/generation"
	"qisitv/backend/internal/modelcatalog"
)

func taskInputFromCanvas(input canvasGenerationInput) modelcatalog.TaskInput {
	return generation.TaskInputFromCanvas(input)
}
