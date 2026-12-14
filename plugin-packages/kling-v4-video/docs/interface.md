# Kling Video 4.0 接口字段

## 协议身份

- 插件 ID：`kling-v4-video`。
- Provider ID：`kling-v4-video`。
- 能力：`video`。
- 默认 Base URL：`https://api-beijing.klingai.com`。
- 鉴权驱动：`bearer`（新版可灵开发者平台单 API Key）。
- 创建：纯文本走 `POST /text-to-video/{model}`；纯关键帧（未指定固定画幅与原声模式）走 `POST /image-to-video/{model}`；含参考图、参考/编辑视频、主体、音色或显式画幅/原声参数走 `POST /omni-video/{model}`（根路径无 `/v1`，支持 `kling-4.0` 与 `kling-4.0-flash`，兼容带前缀写法）。
- 查询：`GET /tasks?task_ids={{taskId}}`。

## 配置字段

| 字段 | 类型 | 必填 | 含义 |
| --- | --- | --- | --- |
| `apiKey` | secret | 是 | Kling API Key (`api-key-kling-...`) |

## 统一字段映射

| 统一字段 | 类型 | 必填 | 上游映射 | 说明 |
| --- | --- | --- | --- | --- |
| `model` | string | 是 | URL path `{model}` | `kling-4.0` 或 `kling-4.0-flash`。 |
| `prompt` | string | 是 | `prompt` / `contents[0].text` | 视频提示词，全能参考可用 `@first_frame_1` / `@middle_frame_1` / `@image_1` / `@last_frame_1` / `@video_1` / `@element_1` / `@voice_1` 引用素材。 |
| `images` | media[] | 否 | `contents` (`first_frame`/`middle_frame`/`refer_image`/`last_frame`) | 按首帧 → 中间帧 → 参考图 → 尾帧顺序排列，最多 10 张；`kling-4.0-flash` 仅支持首帧与参考图。 |
| `videos` | media[] | 否 | `contents` (`feature_video`/`base_video`) | 参考视频或待编辑视频（最多 5 段，需公开 URL）。 |
| `duration` | integer | 否 | `settings.duration` | 整数秒（`kling-4.0` 为 3–30，`kling-4.0-flash` 为 3–20）。 |
| `aspectRatio` | string | 否 | `settings.aspect_ratio` | `21:9` / `16:9` / `9:16` / `1:1` / `4:3` / `3:4` / `adaptive`。 |
| `resolution` | string | 否 | `settings.resolution` | `kling-4.0` 支持 `720p` / `1080p` / `4k`（默认 `1080p`）；`kling-4.0-flash` 仅支持 `720p`。 |
| `watermark` | boolean | 否 | `options.watermark_info.enabled` | 是否同时生成含水印版本。 |
| `providerOptions` | object | 否 | `contents` / `settings` / `options` / 顶层扩展 | 支持 `dynamic_range`（`sdr`/`hdr`，仅 `kling-4.0` 1080p/4k）、`audio`（`native`/`original`）、`elements`（最多 7 个 `[{element_id, id}]`）、`voices`（最多 3 个 `[{voice_id, id}]`，仅 `kling-4.0` 且不可与 `audio=original` 同用）、`external_task_id`、`callback_url` 与顶层浅合并 `body`。 |

## 响应与错误

插件把上游 `data.id` / `data[0].status` / `data[0].outputs[type=video]` 与 `usage`/`billing` 映射为统一结果，优先读取任务级错误描述（`data[0].error.message` / `data[0].message` / `data[0].task_status_msg` / `data[0].fail_reason`）。临时视频 URL 标记为 ephemeral，由宿主立即下载持久化；HTTP 错误、非零业务 `code` 与 `error.code` 保持失败语义。

## 兼容边界

本插件使用 `qisitv.plugin/v3` 清单（含 `variables`），仅适配可灵新一代 Kling 4.0 Bearer API（`POST /text-to-video/{model}`、`POST /image-to-video/{model}`、`POST /omni-video/{model}` + `GET /tasks?task_ids=...`）；旧版 v1/v2/v3 AK+SK JWT 接口请继续使用 `kling-video`。

<!-- QISITV_PLUGIN_MANIFEST_START -->
## Manifest 完整接口定义

以下 JSON 与插件包内实际 `manifest.json` 逐字段一致，覆盖插件身份、权限、配置、鉴权、参数、校验、创建、Agent、查询、取消、结果下载、响应和 Agent 响应映射。`documentation` 字段的值就是当前完整文档；为避免文档在自身内部无限递归，JSON 中仅用等义占位文本表示正文。

```json
{
  "apiVersion": "qisitv.plugin/v3",
  "id": "kling-v4-video",
  "name": "Kling Video 4.0",
  "version": "1.0.0",
  "author": "BeefTV",
  "description": "Kling 4.0 / 4.0 Flash 新版视频 API（Bearer API Key，支持 3–30s、4K 10-bit HDR、多关键帧、主体与音色全能参考）。",
  "permissions": [
    "generation.run",
    "media.read"
  ],
  "configuration": {
    "fields": [
      {
        "name": "apiKey",
        "type": "secret",
        "label": "API Key",
        "required": true
      }
    ]
  },
  "contributes": {
    "providers": [
      {
        "id": "kling-v4-video",
        "label": "Kling Video 4.0",
        "capabilities": [
          "video"
        ],
        "scopes": [
          "admin.system-channel",
          "user.custom-channel",
          "canvas",
          "creation",
          "agent"
        ],
        "baseUrl": "https://api-beijing.klingai.com",
        "requiresPublicMediaUrls": false,
        "mediaTransport": {
          "image": "inline",
          "video": "url"
        },
        "auth": {
          "type": "bearer",
          "field": "apiKey"
        },
        "parameters": [
          {
            "name": "model",
            "type": "string",
            "required": true,
            "mapping": "path",
            "description": "视频模型 ID：kling-4.0 或 kling-4.0-flash。"
          },
          {
            "name": "prompt",
            "type": "string",
            "required": true,
            "mapping": "prompt / contents[0].text",
            "description": "视频提示词。"
          },
          {
            "name": "images",
            "type": "media[]",
            "required": false,
            "mapping": "contents[first_frame/middle_frame/refer_image/last_frame]",
            "description": "关键帧与参考图（最多 10 张；kling-4.0-flash 仅支持首帧与参考图）。"
          },
          {
            "name": "videos",
            "type": "media[]",
            "required": false,
            "mapping": "contents[feature_video/base_video]",
            "description": "特征参考视频或待编辑视频（最多 5 段，需公开 URL）。"
          },
          {
            "name": "duration",
            "type": "integer",
            "required": false,
            "mapping": "settings.duration",
            "description": "输出时长秒数（4.0: 3–30，4.0 Flash: 3–20）。"
          },
          {
            "name": "aspectRatio",
            "type": "string",
            "required": false,
            "mapping": "settings.aspect_ratio",
            "description": "画幅比例（21:9/16:9/9:16/1:1/4:3/3:4/adaptive）。"
          },
          {
            "name": "resolution",
            "type": "string",
            "required": false,
            "mapping": "settings.resolution",
            "description": "清晰度档位（kling-4.0: 720p/1080p/4k；kling-4.0-flash: 720p）。"
          },
          {
            "name": "watermark",
            "type": "boolean",
            "required": false,
            "mapping": "options.watermark_info.enabled",
            "description": "是否同时生成含水印版本。"
          },
          {
            "name": "providerOptions",
            "type": "object",
            "required": false,
            "mapping": "contents/settings/options/body",
            "description": "支持 dynamic_range、audio、elements（≤7）、voices（≤3，仅 4.0）、external_task_id、callback_url 与顶层浅合并 body。"
          }
        ],
        "variables": [
          {
            "name": "modelId",
            "value": {
              "$lower": {
                "$trim": {
                  "$last": {
                    "$split": [
                      {
                        "$trim": {
                          "$coalesce": [
                            {
                              "$ref": "request.model"
                            },
                            ""
                          ]
                        }
                      },
                      "/"
                    ]
                  }
                }
              }
            }
          },
          {
            "name": "isFlash",
            "value": {
              "$eq": [
                {
                  "$ref": "vars.modelId"
                },
                "kling-4.0-flash"
              ]
            }
          },
          {
            "name": "elements",
            "value": {
              "$coalesce": [
                {
                  "$ref": "request.providerOptions.kling-v4-video.elements"
                },
                []
              ]
            }
          },
          {
            "name": "voices",
            "value": {
              "$coalesce": [
                {
                  "$ref": "request.providerOptions.kling-v4-video.voices"
                },
                []
              ]
            }
          },
          {
            "name": "rawResolution",
            "value": {
              "$lower": {
                "$trim": {
                  "$coalesce": [
                    {
                      "$ref": "request.resolution"
                    },
                    ""
                  ]
                }
              }
            }
          },
          {
            "name": "resolution",
            "value": {
              "$if": {
                "condition": {
                  "$in": [
                    {
                      "$ref": "vars.rawResolution"
                    },
                    [
                      "",
                      "auto",
                      "any"
                    ]
                  ]
                },
                "then": {
                  "$if": {
                    "condition": {
                      "$ref": "vars.isFlash"
                    },
                    "then": "720p",
                    "else": "1080p"
                  }
                },
                "else": {
                  "$ref": "vars.rawResolution"
                }
              }
            }
          },
          {
            "name": "aspectRatio",
            "value": {
              "$lower": {
                "$trim": {
                  "$coalesce": [
                    {
                      "$ref": "request.aspectRatio"
                    },
                    ""
                  ]
                }
              }
            }
          },
          {
            "name": "dynamicRange",
            "value": {
              "$lower": {
                "$trim": {
                  "$coalesce": [
                    {
                      "$ref": "request.providerOptions.kling-v4-video.dynamic_range"
                    },
                    ""
                  ]
                }
              }
            }
          },
          {
            "name": "audio",
            "value": {
              "$lower": {
                "$trim": {
                  "$coalesce": [
                    {
                      "$ref": "request.providerOptions.kling-v4-video.audio"
                    },
                    ""
                  ]
                }
              }
            }
          },
          {
            "name": "referImageCount",
            "value": {
              "$len": {
                "$filter": {
                  "from": {
                    "$coalesce": [
                      {
                        "$ref": "request.images"
                      },
                      []
                    ]
                  },
                  "as": "media",
                  "where": {
                    "$not": {
                      "$in": [
                        {
                          "$lower": {
                            "$trim": {
                              "$ref": "media.role"
                            }
                          }
                        },
                        [
                          "first_frame",
                          "middle_frame",
                          "last_frame"
                        ]
                      ]
                    }
                  }
                }
              }
            }
          },
          {
            "name": "isTextOnly",
            "value": {
              "$and": [
                {
                  "$eq": [
                    {
                      "$len": {
                        "$coalesce": [
                          {
                            "$ref": "request.images"
                          },
                          []
                        ]
                      }
                    },
                    0
                  ]
                },
                {
                  "$eq": [
                    {
                      "$len": {
                        "$coalesce": [
                          {
                            "$ref": "request.videos"
                          },
                          []
                        ]
                      }
                    },
                    0
                  ]
                },
                {
                  "$eq": [
                    {
                      "$len": {
                        "$ref": "vars.elements"
                      }
                    },
                    0
                  ]
                },
                {
                  "$eq": [
                    {
                      "$len": {
                        "$ref": "vars.voices"
                      }
                    },
                    0
                  ]
                }
              ]
            }
          },
          {
            "name": "isPureI2V",
            "value": {
              "$and": [
                {
                  "$gt": [
                    {
                      "$len": {
                        "$coalesce": [
                          {
                            "$ref": "request.images"
                          },
                          []
                        ]
                      }
                    },
                    0
                  ]
                },
                {
                  "$eq": [
                    {
                      "$ref": "vars.referImageCount"
                    },
                    0
                  ]
                },
                {
                  "$eq": [
                    {
                      "$len": {
                        "$coalesce": [
                          {
                            "$ref": "request.videos"
                          },
                          []
                        ]
                      }
                    },
                    0
                  ]
                },
                {
                  "$eq": [
                    {
                      "$len": {
                        "$ref": "vars.elements"
                      }
                    },
                    0
                  ]
                },
                {
                  "$eq": [
                    {
                      "$len": {
                        "$ref": "vars.voices"
                      }
                    },
                    0
                  ]
                },
                {
                  "$in": [
                    {
                      "$ref": "vars.aspectRatio"
                    },
                    [
                      "",
                      "adaptive"
                    ]
                  ]
                },
                {
                  "$in": [
                    {
                      "$ref": "vars.audio"
                    },
                    [
                      "",
                      "native"
                    ]
                  ]
                }
              ]
            }
          }
        ],
        "validations": [
          {
            "assert": {
              "$in": [
                {
                  "$ref": "vars.modelId"
                },
                [
                  "kling-4.0",
                  "kling-4.0-flash"
                ]
              ]
            },
            "message": "Kling Video 4.0 插件仅支持 kling-4.0 与 kling-4.0-flash"
          },
          {
            "assert": {
              "$lte": [
                {
                  "$len": {
                    "$coalesce": [
                      {
                        "$ref": "request.images"
                      },
                      []
                    ]
                  }
                },
                10
              ]
            },
            "message": "Kling 4.0 最多支持 10 张图片输入"
          },
          {
            "assert": {
              "$lte": [
                {
                  "$len": {
                    "$coalesce": [
                      {
                        "$ref": "request.videos"
                      },
                      []
                    ]
                  }
                },
                5
              ]
            },
            "message": "Kling 4.0 最多支持 5 段参考视频"
          },
          {
            "assert": {
              "$lte": [
                {
                  "$len": {
                    "$ref": "vars.elements"
                  }
                },
                7
              ]
            },
            "message": "Kling 4.0 最多支持 7 个参考主体"
          },
          {
            "assert": {
              "$lte": [
                {
                  "$len": {
                    "$ref": "vars.voices"
                  }
                },
                3
              ]
            },
            "message": "Kling 4.0 最多支持 3 个参考音色"
          },
          {
            "assert": {
              "$or": [
                {
                  "$not": {
                    "$ref": "vars.isFlash"
                  }
                },
                {
                  "$eq": [
                    {
                      "$len": {
                        "$ref": "vars.voices"
                      }
                    },
                    0
                  ]
                }
              ]
            },
            "message": "Kling 4.0 Flash 不支持音色参考（voices），请使用 kling-4.0"
          },
          {
            "assert": {
              "$lte": [
                {
                  "$add": [
                    {
                      "$add": [
                        {
                          "$len": {
                            "$coalesce": [
                              {
                                "$ref": "request.images"
                              },
                              []
                            ]
                          }
                        },
                        {
                          "$len": {
                            "$coalesce": [
                              {
                                "$ref": "request.videos"
                              },
                              []
                            ]
                          }
                        }
                      ]
                    },
                    {
                      "$add": [
                        {
                          "$len": {
                            "$ref": "vars.elements"
                          }
                        },
                        {
                          "$len": {
                            "$ref": "vars.voices"
                          }
                        }
                      ]
                    }
                  ]
                },
                15
              ]
            },
            "message": "Kling 4.0 图片、视频、主体与音色参考总数不能超过 15"
          },
          {
            "assert": {
              "$lte": [
                {
                  "$len": {
                    "$filter": {
                      "from": {
                        "$coalesce": [
                          {
                            "$ref": "request.images"
                          },
                          []
                        ]
                      },
                      "as": "media",
                      "where": {
                        "$eq": [
                          {
                            "$lower": {
                              "$trim": {
                                "$ref": "media.role"
                              }
                            }
                          },
                          "first_frame"
                        ]
                      }
                    }
                  }
                },
                1
              ]
            },
            "message": "Kling 4.0 最多只能指定 1 张首帧"
          },
          {
            "assert": {
              "$lte": [
                {
                  "$len": {
                    "$filter": {
                      "from": {
                        "$coalesce": [
                          {
                            "$ref": "request.images"
                          },
                          []
                        ]
                      },
                      "as": "media",
                      "where": {
                        "$eq": [
                          {
                            "$lower": {
                              "$trim": {
                                "$ref": "media.role"
                              }
                            }
                          },
                          "last_frame"
                        ]
                      }
                    }
                  }
                },
                1
              ]
            },
            "message": "Kling 4.0 最多只能指定 1 张尾帧"
          },
          {
            "assert": {
              "$or": [
                {
                  "$not": {
                    "$ref": "vars.isFlash"
                  }
                },
                {
                  "$eq": [
                    {
                      "$len": {
                        "$filter": {
                          "from": {
                            "$coalesce": [
                              {
                                "$ref": "request.images"
                              },
                              []
                            ]
                          },
                          "as": "media",
                          "where": {
                            "$in": [
                              {
                                "$lower": {
                                  "$trim": {
                                    "$ref": "media.role"
                                  }
                                }
                              },
                              [
                                "middle_frame",
                                "last_frame"
                              ]
                            ]
                          }
                        }
                      }
                    },
                    0
                  ]
                }
              ]
            },
            "message": "Kling 4.0 Flash 仅支持首帧与参考图，不支持中间帧或尾帧"
          },
          {
            "assert": {
              "$or": [
                {
                  "$not": {
                    "$ref": "vars.isFlash"
                  }
                },
                {
                  "$eq": [
                    {
                      "$ref": "vars.resolution"
                    },
                    "720p"
                  ]
                }
              ]
            },
            "message": "Kling 4.0 Flash 仅支持 720p 分辨率"
          },
          {
            "assert": {
              "$in": [
                {
                  "$ref": "vars.resolution"
                },
                [
                  "720p",
                  "1080p",
                  "4k"
                ]
              ]
            },
            "message": "Kling 4.0 分辨率仅支持 720p、1080p 或 4k"
          },
          {
            "assert": {
              "$or": [
                {
                  "$lte": [
                    {
                      "$coalesce": [
                        {
                          "$ref": "request.duration"
                        },
                        0
                      ]
                    },
                    0
                  ]
                },
                {
                  "$and": [
                    {
                      "$gte": [
                        {
                          "$ref": "request.duration"
                        },
                        3
                      ]
                    },
                    {
                      "$lte": [
                        {
                          "$ref": "request.duration"
                        },
                        {
                          "$if": {
                            "condition": {
                              "$ref": "vars.isFlash"
                            },
                            "then": 20,
                            "else": 30
                          }
                        }
                      ]
                    }
                  ]
                }
              ]
            },
            "message": "Kling 4.0 时长须在 3–30 秒之间（Kling 4.0 Flash 为 3–20 秒）"
          },
          {
            "assert": {
              "$in": [
                {
                  "$ref": "vars.dynamicRange"
                },
                [
                  "",
                  "sdr",
                  "hdr"
                ]
              ]
            },
            "message": "Kling 4.0 的 dynamic_range 仅支持 sdr 或 hdr"
          },
          {
            "assert": {
              "$or": [
                {
                  "$ne": [
                    {
                      "$ref": "vars.dynamicRange"
                    },
                    "hdr"
                  ]
                },
                {
                  "$and": [
                    {
                      "$not": {
                        "$ref": "vars.isFlash"
                      }
                    },
                    {
                      "$in": [
                        {
                          "$ref": "vars.resolution"
                        },
                        [
                          "1080p",
                          "4k"
                        ]
                      ]
                    }
                  ]
                }
              ]
            },
            "message": "Kling 4.0 HDR 仅支持 kling-4.0 的 1080p 或 4k 分辨率"
          },
          {
            "assert": {
              "$in": [
                {
                  "$ref": "vars.audio"
                },
                [
                  "",
                  "native",
                  "original"
                ]
              ]
            },
            "message": "Kling 4.0 的 audio 仅支持 native 或 original"
          },
          {
            "assert": {
              "$or": [
                {
                  "$ne": [
                    {
                      "$ref": "vars.audio"
                    },
                    "original"
                  ]
                },
                {
                  "$gt": [
                    {
                      "$len": {
                        "$coalesce": [
                          {
                            "$ref": "request.videos"
                          },
                          []
                        ]
                      }
                    },
                    0
                  ]
                }
              ]
            },
            "message": "Kling 4.0 设置 audio=original 时须至少传入 1 段参考或待编辑视频"
          },
          {
            "assert": {
              "$or": [
                {
                  "$ne": [
                    {
                      "$ref": "vars.audio"
                    },
                    "original"
                  ]
                },
                {
                  "$eq": [
                    {
                      "$len": {
                        "$ref": "vars.voices"
                      }
                    },
                    0
                  ]
                }
              ]
            },
            "message": "Kling 4.0 设置 audio=original 时不可同时引用音色（voices）"
          }
        ],
        "create": {
          "method": "POST",
          "path": "/omni-video/kling-4.0",
          "originPath": true,
          "pathTemplate": {
            "$concat": [
              {
                "$if": {
                  "condition": {
                    "$ref": "vars.isTextOnly"
                  },
                  "then": "/text-to-video/",
                  "else": {
                    "$if": {
                      "condition": {
                        "$ref": "vars.isPureI2V"
                      },
                      "then": "/image-to-video/",
                      "else": "/omni-video/"
                    }
                  }
                }
              },
              {
                "$ref": "vars.modelId"
              }
            ]
          },
          "contentType": "application/json",
          "body": {
            "$merge": [
              {
                "$if": {
                  "condition": {
                    "$ref": "vars.isTextOnly"
                  },
                  "then": {
                    "prompt": {
                      "$ref": "request.prompt"
                    },
                    "settings": {
                      "resolution": {
                        "$ref": "vars.resolution"
                      },
                      "dynamic_range": {
                        "$omitEmpty": {
                          "$if": {
                            "condition": {
                              "$not": {
                                "$ref": "vars.isFlash"
                              }
                            },
                            "then": {
                              "$ref": "vars.dynamicRange"
                            },
                            "else": null
                          }
                        }
                      },
                      "aspect_ratio": {
                        "$if": {
                          "condition": {
                            "$in": [
                              {
                                "$ref": "vars.aspectRatio"
                              },
                              [
                                "21:9",
                                "16:9",
                                "9:16",
                                "1:1",
                                "4:3",
                                "3:4"
                              ]
                            ]
                          },
                          "then": {
                            "$ref": "vars.aspectRatio"
                          },
                          "else": "16:9"
                        }
                      },
                      "duration": {
                        "$omitEmpty": {
                          "$if": {
                            "condition": {
                              "$gte": [
                                {
                                  "$ref": "request.duration"
                                },
                                3
                              ]
                            },
                            "then": {
                              "$toInt": {
                                "$ref": "request.duration"
                              }
                            },
                            "else": null
                          }
                        }
                      }
                    },
                    "options": {
                      "callback_url": {
                        "$omitEmpty": {
                          "$ref": "request.providerOptions.kling-v4-video.callback_url"
                        }
                      },
                      "external_task_id": {
                        "$omitEmpty": {
                          "$ref": "request.providerOptions.kling-v4-video.external_task_id"
                        }
                      },
                      "watermark_info": {
                        "enabled": {
                          "$toBool": {
                            "$ref": "request.watermark"
                          }
                        }
                      }
                    }
                  },
                  "else": {
                    "$if": {
                      "condition": {
                        "$ref": "vars.isPureI2V"
                      },
                      "then": {
                        "contents": {
                          "$concatArrays": [
                            [
                              {
                                "type": "prompt",
                                "text": {
                                  "$ref": "request.prompt"
                                }
                              }
                            ],
                            {
                              "$map": {
                                "from": {
                                  "$filter": {
                                    "from": {
                                      "$sortByOrder": {
                                        "$ref": "request.images"
                                      }
                                    },
                                    "as": "media",
                                    "where": {
                                      "$eq": [
                                        {
                                          "$lower": {
                                            "$trim": {
                                              "$ref": "media.role"
                                            }
                                          }
                                        },
                                        "first_frame"
                                      ]
                                    }
                                  }
                                },
                                "as": "media",
                                "in": {
                                  "type": "first_frame",
                                  "url": {
                                    "$ref": "media.value"
                                  },
                                  "id": {
                                    "$omitEmpty": {
                                      "$if": {
                                        "condition": {
                                          "$ref": "vars.isFlash"
                                        },
                                        "then": null,
                                        "else": {
                                          "$concat": [
                                            "first_frame_",
                                            {
                                              "$add": [
                                                {
                                                  "$ref": "mediaIndex"
                                                },
                                                1
                                              ]
                                            }
                                          ]
                                        }
                                      }
                                    }
                                  }
                                }
                              }
                            },
                            {
                              "$map": {
                                "from": {
                                  "$filter": {
                                    "from": {
                                      "$sortByOrder": {
                                        "$ref": "request.images"
                                      }
                                    },
                                    "as": "media",
                                    "where": {
                                      "$eq": [
                                        {
                                          "$lower": {
                                            "$trim": {
                                              "$ref": "media.role"
                                            }
                                          }
                                        },
                                        "middle_frame"
                                      ]
                                    }
                                  }
                                },
                                "as": "media",
                                "in": {
                                  "type": "middle_frame",
                                  "url": {
                                    "$ref": "media.value"
                                  },
                                  "id": {
                                    "$concat": [
                                      "middle_frame_",
                                      {
                                        "$add": [
                                          {
                                            "$ref": "mediaIndex"
                                          },
                                          1
                                        ]
                                      }
                                    ]
                                  }
                                }
                              }
                            },
                            {
                              "$map": {
                                "from": {
                                  "$filter": {
                                    "from": {
                                      "$sortByOrder": {
                                        "$ref": "request.images"
                                      }
                                    },
                                    "as": "media",
                                    "where": {
                                      "$eq": [
                                        {
                                          "$lower": {
                                            "$trim": {
                                              "$ref": "media.role"
                                            }
                                          }
                                        },
                                        "last_frame"
                                      ]
                                    }
                                  }
                                },
                                "as": "media",
                                "in": {
                                  "type": "last_frame",
                                  "url": {
                                    "$ref": "media.value"
                                  },
                                  "id": {
                                    "$concat": [
                                      "last_frame_",
                                      {
                                        "$add": [
                                          {
                                            "$ref": "mediaIndex"
                                          },
                                          1
                                        ]
                                      }
                                    ]
                                  }
                                }
                              }
                            }
                          ]
                        },
                        "settings": {
                          "resolution": {
                            "$ref": "vars.resolution"
                          },
                          "dynamic_range": {
                            "$omitEmpty": {
                              "$if": {
                                "condition": {
                                  "$not": {
                                    "$ref": "vars.isFlash"
                                  }
                                },
                                "then": {
                                  "$ref": "vars.dynamicRange"
                                },
                                "else": null
                              }
                            }
                          },
                          "duration": {
                            "$omitEmpty": {
                              "$if": {
                                "condition": {
                                  "$gte": [
                                    {
                                      "$ref": "request.duration"
                                    },
                                    3
                                  ]
                                },
                                "then": {
                                  "$toInt": {
                                    "$ref": "request.duration"
                                  }
                                },
                                "else": null
                              }
                            }
                          }
                        },
                        "options": {
                          "callback_url": {
                            "$omitEmpty": {
                              "$ref": "request.providerOptions.kling-v4-video.callback_url"
                            }
                          },
                          "external_task_id": {
                            "$omitEmpty": {
                              "$ref": "request.providerOptions.kling-v4-video.external_task_id"
                            }
                          },
                          "watermark_info": {
                            "enabled": {
                              "$toBool": {
                                "$ref": "request.watermark"
                              }
                            }
                          }
                        }
                      },
                      "else": {
                        "contents": {
                          "$concatArrays": [
                            [
                              {
                                "type": "prompt",
                                "text": {
                                  "$ref": "request.prompt"
                                }
                              }
                            ],
                            {
                              "$map": {
                                "from": {
                                  "$filter": {
                                    "from": {
                                      "$sortByOrder": {
                                        "$ref": "request.images"
                                      }
                                    },
                                    "as": "media",
                                    "where": {
                                      "$eq": [
                                        {
                                          "$lower": {
                                            "$trim": {
                                              "$ref": "media.role"
                                            }
                                          }
                                        },
                                        "first_frame"
                                      ]
                                    }
                                  }
                                },
                                "as": "media",
                                "in": {
                                  "type": "first_frame",
                                  "url": {
                                    "$ref": "media.value"
                                  },
                                  "id": {
                                    "$concat": [
                                      "first_frame_",
                                      {
                                        "$add": [
                                          {
                                            "$ref": "mediaIndex"
                                          },
                                          1
                                        ]
                                      }
                                    ]
                                  }
                                }
                              }
                            },
                            {
                              "$map": {
                                "from": {
                                  "$filter": {
                                    "from": {
                                      "$sortByOrder": {
                                        "$ref": "request.images"
                                      }
                                    },
                                    "as": "media",
                                    "where": {
                                      "$eq": [
                                        {
                                          "$lower": {
                                            "$trim": {
                                              "$ref": "media.role"
                                            }
                                          }
                                        },
                                        "middle_frame"
                                      ]
                                    }
                                  }
                                },
                                "as": "media",
                                "in": {
                                  "type": "middle_frame",
                                  "url": {
                                    "$ref": "media.value"
                                  },
                                  "id": {
                                    "$concat": [
                                      "middle_frame_",
                                      {
                                        "$add": [
                                          {
                                            "$ref": "mediaIndex"
                                          },
                                          1
                                        ]
                                      }
                                    ]
                                  }
                                }
                              }
                            },
                            {
                              "$map": {
                                "from": {
                                  "$filter": {
                                    "from": {
                                      "$sortByOrder": {
                                        "$ref": "request.images"
                                      }
                                    },
                                    "as": "media",
                                    "where": {
                                      "$not": {
                                        "$in": [
                                          {
                                            "$lower": {
                                              "$trim": {
                                                "$ref": "media.role"
                                              }
                                            }
                                          },
                                          [
                                            "first_frame",
                                            "middle_frame",
                                            "last_frame"
                                          ]
                                        ]
                                      }
                                    }
                                  }
                                },
                                "as": "media",
                                "in": {
                                  "type": "refer_image",
                                  "url": {
                                    "$ref": "media.value"
                                  },
                                  "id": {
                                    "$concat": [
                                      "image_",
                                      {
                                        "$add": [
                                          {
                                            "$ref": "mediaIndex"
                                          },
                                          1
                                        ]
                                      }
                                    ]
                                  }
                                }
                              }
                            },
                            {
                              "$map": {
                                "from": {
                                  "$filter": {
                                    "from": {
                                      "$sortByOrder": {
                                        "$ref": "request.images"
                                      }
                                    },
                                    "as": "media",
                                    "where": {
                                      "$eq": [
                                        {
                                          "$lower": {
                                            "$trim": {
                                              "$ref": "media.role"
                                            }
                                          }
                                        },
                                        "last_frame"
                                      ]
                                    }
                                  }
                                },
                                "as": "media",
                                "in": {
                                  "type": "last_frame",
                                  "url": {
                                    "$ref": "media.value"
                                  },
                                  "id": {
                                    "$concat": [
                                      "last_frame_",
                                      {
                                        "$add": [
                                          {
                                            "$ref": "mediaIndex"
                                          },
                                          1
                                        ]
                                      }
                                    ]
                                  }
                                }
                              }
                            },
                            {
                              "$map": {
                                "from": {
                                  "$sortByOrder": {
                                    "$ref": "request.videos"
                                  }
                                },
                                "as": "media",
                                "in": {
                                  "type": {
                                    "$if": {
                                      "condition": {
                                        "$eq": [
                                          {
                                            "$lower": {
                                              "$trim": {
                                                "$ref": "media.role"
                                              }
                                            }
                                          },
                                          "base_video"
                                        ]
                                      },
                                      "then": "base_video",
                                      "else": "feature_video"
                                    }
                                  },
                                  "url": {
                                    "$ref": "media.value"
                                  },
                                  "id": {
                                    "$concat": [
                                      "video_",
                                      {
                                        "$add": [
                                          {
                                            "$ref": "mediaIndex"
                                          },
                                          1
                                        ]
                                      }
                                    ]
                                  }
                                }
                              }
                            },
                            {
                              "$map": {
                                "from": {
                                  "$ref": "vars.elements"
                                },
                                "as": "elem",
                                "in": {
                                  "type": "element",
                                  "element_id": {
                                    "$ref": "elem.element_id"
                                  },
                                  "id": {
                                    "$coalesce": [
                                      {
                                        "$ref": "elem.id"
                                      },
                                      {
                                        "$concat": [
                                          "element_",
                                          {
                                            "$add": [
                                              {
                                                "$ref": "elemIndex"
                                              },
                                              1
                                            ]
                                          }
                                        ]
                                      }
                                    ]
                                  }
                                }
                              }
                            },
                            {
                              "$map": {
                                "from": {
                                  "$ref": "vars.voices"
                                },
                                "as": "voice",
                                "in": {
                                  "type": "voice",
                                  "voice_id": {
                                    "$ref": "voice.voice_id"
                                  },
                                  "id": {
                                    "$coalesce": [
                                      {
                                        "$ref": "voice.id"
                                      },
                                      {
                                        "$concat": [
                                          "voice_",
                                          {
                                            "$add": [
                                              {
                                                "$ref": "voiceIndex"
                                              },
                                              1
                                            ]
                                          }
                                        ]
                                      }
                                    ]
                                  }
                                }
                              }
                            }
                          ]
                        },
                        "settings": {
                          "audio": {
                            "$omitEmpty": {
                              "$ref": "vars.audio"
                            }
                          },
                          "resolution": {
                            "$ref": "vars.resolution"
                          },
                          "dynamic_range": {
                            "$omitEmpty": {
                              "$if": {
                                "condition": {
                                  "$not": {
                                    "$ref": "vars.isFlash"
                                  }
                                },
                                "then": {
                                  "$ref": "vars.dynamicRange"
                                },
                                "else": null
                              }
                            }
                          },
                          "aspect_ratio": {
                            "$if": {
                              "condition": {
                                "$in": [
                                  {
                                    "$ref": "vars.aspectRatio"
                                  },
                                  [
                                    "21:9",
                                    "16:9",
                                    "9:16",
                                    "1:1",
                                    "4:3",
                                    "3:4",
                                    "adaptive"
                                  ]
                                ]
                              },
                              "then": {
                                "$ref": "vars.aspectRatio"
                              },
                              "else": "adaptive"
                            }
                          },
                          "duration": {
                            "$omitEmpty": {
                              "$if": {
                                "condition": {
                                  "$gte": [
                                    {
                                      "$ref": "request.duration"
                                    },
                                    3
                                  ]
                                },
                                "then": {
                                  "$toInt": {
                                    "$ref": "request.duration"
                                  }
                                },
                                "else": null
                              }
                            }
                          }
                        },
                        "options": {
                          "callback_url": {
                            "$omitEmpty": {
                              "$ref": "request.providerOptions.kling-v4-video.callback_url"
                            }
                          },
                          "external_task_id": {
                            "$omitEmpty": {
                              "$ref": "request.providerOptions.kling-v4-video.external_task_id"
                            }
                          },
                          "watermark_info": {
                            "enabled": {
                              "$toBool": {
                                "$ref": "request.watermark"
                              }
                            }
                          }
                        }
                      }
                    }
                  }
                }
              },
              {
                "$coalesce": [
                  {
                    "$ref": "request.providerOptions.kling-v4-video.body"
                  },
                  {
                    "$ref": "request.providerOptions.kling-v4-video.extra_body"
                  },
                  {}
                ]
              }
            ]
          }
        },
        "poll": {
          "method": "GET",
          "path": "/tasks",
          "originPath": true,
          "query": {
            "task_ids": {
              "$ref": "taskId"
            }
          }
        },
        "response": {
          "taskId": {
            "$coalesce": [
              {
                "$ref": "response.data.id"
              },
              {
                "$ref": "response.data.0.id"
              },
              {
                "$ref": "taskId"
              }
            ]
          },
          "status": {
            "$coalesce": [
              {
                "$ref": "response.data.0.status"
              },
              {
                "$ref": "response.data.status"
              },
              "pending"
            ]
          },
          "message": {
            "$coalesce": [
              {
                "$ref": "response.data.0.error.message"
              },
              {
                "$ref": "response.data.0.message"
              },
              {
                "$ref": "response.data.0.task_status_msg"
              },
              {
                "$ref": "response.data.0.fail_reason"
              },
              {
                "$ref": "response.error.message"
              },
              {
                "$ref": "response.message"
              }
            ]
          },
          "videos": {
            "$filter": {
              "from": {
                "$coalesce": [
                  {
                    "$ref": "response.data.0.outputs"
                  },
                  []
                ]
              },
              "as": "item",
              "where": {
                "$eq": [
                  {
                    "$ref": "item.type"
                  },
                  "video"
                ]
              }
            }
          },
          "usage": {
            "$coalesce": [
              {
                "$ref": "response.data.0.usage"
              },
              {
                "$ref": "response.data.0.billing.0"
              }
            ]
          },
          "errorPaths": [
            "code",
            "error.code"
          ],
          "resultEphemeral": true
        }
      }
    ]
  },
  "documentation": "<当前插件的完整 documentation，由 README.md 与 docs/interface.md 拼接而成；为避免 JSON 递归，此处不重复展开正文。>"
}
```
<!-- QISITV_PLUGIN_MANIFEST_END -->
