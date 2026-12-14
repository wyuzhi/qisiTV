# Kling Image 4.0 接口字段

## 协议身份

- 插件 ID：`kling-v4-image`。
- Provider ID：`kling-v4-image`。
- 能力：`image`。
- 默认 Base URL：`https://api-beijing.klingai.com`。
- 鉴权驱动：`bearer`（新版可灵开发者平台单 API Key）。
- 创建：`kling-image-4.0` / `kling-4.0` 走 `POST /image-generation/kling-4.0`，`kling-long-image-4.0` 走 `POST /long-image-generation/kling-4.0`（根路径，无 `/v1` 前缀）。
- 查询：`GET /tasks?task_ids={{taskId}}`。

## 配置字段

| 字段 | 类型 | 必填 | 含义 |
| --- | --- | --- | --- |
| `apiKey` | secret | 是 | Kling API Key (`api-key-kling-...`) |

## 统一字段映射

| 统一字段 | 类型 | 必填 | 上游映射 | 说明 |
| --- | --- | --- | --- | --- |
| `model` | string | 是 | URL path 路由 | `kling-image-4.0`、`kling-4.0` 或 `kling-long-image-4.0`（兼容带前缀写法）。 |
| `prompt` | string | 是 | `contents[0].text` | 图片提示词，支持 `@image_1` / `@element_1` / `@style_1` / `@subject_1` 引用素材。 |
| `images` | media[] | 否 | `contents` (`refer_image`/`style_refer_image`/`subject_refer_image`) | 标准图最多 10 张（与 `elements` 合计 ≤10）；长图 `ecommerce` 必填 1–3 张 `refer_image`，`webpage` 可选 ≤1 张 `style_refer_image` 与 ≤1 张 `subject_refer_image`。 |
| `imageCount` | integer | 否 | `settings.n` | 标准单图模式输出张数（1–9）；长图固定输出 1 张。 |
| `aspectRatio` | string | 否 | `settings.aspect_ratio` | 仅标准图生效：`16:9` / `9:16` / `1:1` / `4:3` / `3:4` / `3:2` / `2:3` / `21:9` / `auto`。 |
| `resolution` | string | 否 | `settings.resolution` | 标准图：`2k` / `4k` / `8k`（默认 `2k`）；长图：`1k` / `2k`（默认 `1k`）。 |
| `watermark` | boolean | 否 | `options.watermark_info.enabled` | 是否同时生成含水印版本。 |
| `providerOptions` | object | 否 | `contents` / `settings` / `options` / 顶层扩展 | 标准图支持 `result_type`（`single`/`series`）、`series_amount`（`2–10`/`auto`）、`elements`（`[{element_id, id}]`）；长图支持 `skill`（`ecommerce`/`webpage`）、`length`（`short`/`medium`/`long`，仅 `ecommerce`）；通用支持 `external_task_id`、`callback_url` 与顶层浅合并 `body`。 |

## 响应与错误

插件把上游 `data.id` / `data[0].status` / `data[0].outputs[type=image]` 与 `usage`/`billing` 映射为统一结果，优先读取任务级错误描述（`data[0].error.message` / `data[0].message` / `data[0].task_status_msg` / `data[0].fail_reason`）。临时图片 URL 标记为 ephemeral，由宿主立即下载持久化；HTTP 错误、非零业务 `code` 与 `error.code` 保持失败语义。

## 兼容边界

本插件使用 `qisitv.plugin/v3` 清单（含 `variables`），仅适配可灵新一代 Kling 4.0 Bearer API（`POST /image-generation/kling-4.0`、`POST /long-image-generation/kling-4.0` + `GET /tasks?task_ids=...`）；旧版 v1/v2 AK+SK JWT 接口请继续使用 `kling-image`。

<!-- QISITV_PLUGIN_MANIFEST_START -->
## Manifest 完整接口定义

以下 JSON 与插件包内实际 `manifest.json` 逐字段一致，覆盖插件身份、权限、配置、鉴权、参数、校验、创建、Agent、查询、取消、结果下载、响应和 Agent 响应映射。`documentation` 字段的值就是当前完整文档；为避免文档在自身内部无限递归，JSON 中仅用等义占位文本表示正文。

```json
{
  "apiVersion": "qisitv.plugin/v3",
  "id": "kling-v4-image",
  "name": "Kling Image 4.0",
  "version": "1.0.0",
  "author": "BeefTV",
  "description": "Kling Image 4.0 新版 API（Bearer API Key，支持 2K/4K/8K、多图与主体参考、连贯组图及长图生成）。",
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
        "id": "kling-v4-image",
        "label": "Kling Image 4.0",
        "capabilities": [
          "image"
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
          "image": "inline"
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
            "description": "模型标识（kling-image-4.0、kling-4.0 或 kling-long-image-4.0）。"
          },
          {
            "name": "prompt",
            "type": "string",
            "required": true,
            "mapping": "contents[0].text",
            "description": "图片提示词。"
          },
          {
            "name": "images",
            "type": "media[]",
            "required": false,
            "mapping": "contents[refer_image/style_refer_image/subject_refer_image]",
            "description": "参考图；标准图最多 10 张（含主体），长图 ecommerce 必填 1–3 张，webpage 可选 style_refer_image 与 subject_refer_image 各 1 张。"
          },
          {
            "name": "imageCount",
            "type": "integer",
            "required": false,
            "mapping": "settings.n",
            "description": "标准单图模式输出数量（1–9）；长图固定输出 1 张。"
          },
          {
            "name": "aspectRatio",
            "type": "string",
            "required": false,
            "mapping": "settings.aspect_ratio",
            "description": "画面比例（仅标准图），默认 auto。"
          },
          {
            "name": "resolution",
            "type": "string",
            "required": false,
            "mapping": "settings.resolution",
            "description": "分辨率档位：标准图 2k/4k/8k（默认 2k）；长图 1k/2k（默认 1k）。"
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
            "description": "支持 result_type、series_amount、elements（标准图）、skill/length（长图）、external_task_id、callback_url 与顶层浅合并 body。"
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
            "name": "isLongImage",
            "value": {
              "$eq": [
                {
                  "$ref": "vars.modelId"
                },
                "kling-long-image-4.0"
              ]
            }
          },
          {
            "name": "resultType",
            "value": {
              "$coalesce": [
                {
                  "$lower": {
                    "$trim": {
                      "$coalesce": [
                        {
                          "$ref": "request.providerOptions.kling-v4-image.result_type"
                        },
                        ""
                      ]
                    }
                  }
                },
                "single"
              ]
            }
          },
          {
            "name": "elements",
            "value": {
              "$coalesce": [
                {
                  "$ref": "request.providerOptions.kling-v4-image.elements"
                },
                []
              ]
            }
          },
          {
            "name": "skill",
            "value": {
              "$lower": {
                "$trim": {
                  "$coalesce": [
                    {
                      "$ref": "request.providerOptions.kling-v4-image.skill"
                    },
                    ""
                  ]
                }
              }
            }
          },
          {
            "name": "length",
            "value": {
              "$lower": {
                "$trim": {
                  "$coalesce": [
                    {
                      "$ref": "request.providerOptions.kling-v4-image.length"
                    },
                    ""
                  ]
                }
              }
            }
          },
          {
            "name": "styleReferImages",
            "value": {
              "$filter": {
                "from": {
                  "$sortByOrder": {
                    "$coalesce": [
                      {
                        "$ref": "request.images"
                      },
                      []
                    ]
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
                    "style_refer_image"
                  ]
                }
              }
            }
          },
          {
            "name": "subjectReferImages",
            "value": {
              "$filter": {
                "from": {
                  "$sortByOrder": {
                    "$coalesce": [
                      {
                        "$ref": "request.images"
                      },
                      []
                    ]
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
                    "subject_refer_image"
                  ]
                }
              }
            }
          },
          {
            "name": "referImages",
            "value": {
              "$filter": {
                "from": {
                  "$sortByOrder": {
                    "$coalesce": [
                      {
                        "$ref": "request.images"
                      },
                      []
                    ]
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
                        "style_refer_image",
                        "subject_refer_image"
                      ]
                    ]
                  }
                }
              }
            }
          },
          {
            "name": "reqResolution",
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
            "name": "reqQuality",
            "value": {
              "$lower": {
                "$trim": {
                  "$coalesce": [
                    {
                      "$ref": "request.quality"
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
                  "$not": {
                    "$in": [
                      {
                        "$ref": "vars.reqResolution"
                      },
                      [
                        "",
                        "auto",
                        "any"
                      ]
                    ]
                  }
                },
                "then": {
                  "$ref": "vars.reqResolution"
                },
                "else": {
                  "$if": {
                    "condition": {
                      "$not": {
                        "$in": [
                          {
                            "$ref": "vars.reqQuality"
                          },
                          [
                            "",
                            "auto",
                            "any"
                          ]
                        ]
                      }
                    },
                    "then": {
                      "$ref": "vars.reqQuality"
                    },
                    "else": {
                      "$if": {
                        "condition": {
                          "$ref": "vars.isLongImage"
                        },
                        "then": "1k",
                        "else": "2k"
                      }
                    }
                  }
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
                  "kling-image-4.0",
                  "kling-4.0",
                  "kling-long-image-4.0"
                ]
              ]
            },
            "message": "Kling Image 4.0 插件仅支持 kling-image-4.0、kling-4.0 或 kling-long-image-4.0 模型"
          },
          {
            "assert": {
              "$or": [
                {
                  "$ref": "vars.isLongImage"
                },
                {
                  "$lte": [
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
                            "$ref": "vars.elements"
                          }
                        }
                      ]
                    },
                    10
                  ]
                }
              ]
            },
            "message": "Kling Image 4.0 最多支持 10 张参考图与参考主体（合计）"
          },
          {
            "assert": {
              "$or": [
                {
                  "$ref": "vars.isLongImage"
                },
                {
                  "$in": [
                    {
                      "$ref": "vars.resultType"
                    },
                    [
                      "single",
                      "series"
                    ]
                  ]
                }
              ]
            },
            "message": "Kling Image 4.0 的 result_type 仅支持 single 或 series"
          },
          {
            "assert": {
              "$or": [
                {
                  "$ref": "vars.isLongImage"
                },
                {
                  "$eq": [
                    {
                      "$ref": "vars.resultType"
                    },
                    "series"
                  ]
                },
                {
                  "$lte": [
                    {
                      "$coalesce": [
                        {
                          "$ref": "request.imageCount"
                        },
                        1
                      ]
                    },
                    9
                  ]
                }
              ]
            },
            "message": "Kling Image 4.0 单图模式每次最多生成 9 张"
          },
          {
            "assert": {
              "$or": [
                {
                  "$ref": "vars.isLongImage"
                },
                {
                  "$in": [
                    {
                      "$ref": "vars.resolution"
                    },
                    [
                      "2k",
                      "4k",
                      "8k"
                    ]
                  ]
                }
              ]
            },
            "message": "Kling Image 4.0 分辨率仅支持 2k、4k 或 8k"
          },
          {
            "assert": {
              "$or": [
                {
                  "$not": {
                    "$ref": "vars.isLongImage"
                  }
                },
                {
                  "$in": [
                    {
                      "$ref": "vars.skill"
                    },
                    [
                      "ecommerce",
                      "webpage"
                    ]
                  ]
                }
              ]
            },
            "message": "Kling 长图生成须指定 skill 为 ecommerce 或 webpage"
          },
          {
            "assert": {
              "$or": [
                {
                  "$not": {
                    "$ref": "vars.isLongImage"
                  }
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
                }
              ]
            },
            "message": "Kling 长图生成不支持主体库（elements）引用"
          },
          {
            "assert": {
              "$or": [
                {
                  "$not": {
                    "$ref": "vars.isLongImage"
                  }
                },
                {
                  "$in": [
                    {
                      "$ref": "vars.resolution"
                    },
                    [
                      "1k",
                      "2k"
                    ]
                  ]
                }
              ]
            },
            "message": "Kling 长图生成分辨率仅支持 1k 或 2k"
          },
          {
            "assert": {
              "$or": [
                {
                  "$not": {
                    "$ref": "vars.isLongImage"
                  }
                },
                {
                  "$lte": [
                    {
                      "$coalesce": [
                        {
                          "$ref": "request.imageCount"
                        },
                        1
                      ]
                    },
                    1
                  ]
                }
              ]
            },
            "message": "Kling 长图生成每次固定输出 1 张完整长图"
          },
          {
            "assert": {
              "$or": [
                {
                  "$not": {
                    "$ref": "vars.isLongImage"
                  }
                },
                {
                  "$ne": [
                    {
                      "$ref": "vars.skill"
                    },
                    "ecommerce"
                  ]
                },
                {
                  "$and": [
                    {
                      "$in": [
                        {
                          "$ref": "vars.length"
                        },
                        [
                          "",
                          "short",
                          "medium",
                          "long"
                        ]
                      ]
                    },
                    {
                      "$gte": [
                        {
                          "$len": {
                            "$ref": "vars.referImages"
                          }
                        },
                        1
                      ]
                    },
                    {
                      "$lte": [
                        {
                          "$len": {
                            "$ref": "vars.referImages"
                          }
                        },
                        3
                      ]
                    },
                    {
                      "$eq": [
                        {
                          "$len": {
                            "$ref": "vars.styleReferImages"
                          }
                        },
                        0
                      ]
                    },
                    {
                      "$eq": [
                        {
                          "$len": {
                            "$ref": "vars.subjectReferImages"
                          }
                        },
                        0
                      ]
                    }
                  ]
                }
              ]
            },
            "message": "Kling 电商详情页长图须传入 1–3 张商品参考图（不支持 style/subject_refer_image），length 仅支持 short/medium/long"
          },
          {
            "assert": {
              "$or": [
                {
                  "$not": {
                    "$ref": "vars.isLongImage"
                  }
                },
                {
                  "$ne": [
                    {
                      "$ref": "vars.skill"
                    },
                    "webpage"
                  ]
                },
                {
                  "$and": [
                    {
                      "$eq": [
                        {
                          "$ref": "vars.length"
                        },
                        ""
                      ]
                    },
                    {
                      "$eq": [
                        {
                          "$len": {
                            "$ref": "vars.referImages"
                          }
                        },
                        0
                      ]
                    },
                    {
                      "$lte": [
                        {
                          "$len": {
                            "$ref": "vars.styleReferImages"
                          }
                        },
                        1
                      ]
                    },
                    {
                      "$lte": [
                        {
                          "$len": {
                            "$ref": "vars.subjectReferImages"
                          }
                        },
                        1
                      ]
                    }
                  ]
                }
              ]
            },
            "message": "Kling 网页设计长图不支持 length 与普通 refer_image，仅支持 style_refer_image 与 subject_refer_image 各最多 1 张"
          }
        ],
        "create": {
          "method": "POST",
          "path": "/image-generation/kling-4.0",
          "originPath": true,
          "pathTemplate": {
            "$if": {
              "condition": {
                "$ref": "vars.isLongImage"
              },
              "then": "/long-image-generation/kling-4.0",
              "else": "/image-generation/kling-4.0"
            }
          },
          "contentType": "application/json",
          "body": {
            "$merge": [
              {
                "$if": {
                  "condition": {
                    "$ref": "vars.isLongImage"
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
                              "$ref": "vars.referImages"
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
                              "$ref": "vars.styleReferImages"
                            },
                            "as": "media",
                            "in": {
                              "type": "style_refer_image",
                              "url": {
                                "$ref": "media.value"
                              },
                              "id": {
                                "$concat": [
                                  "style_",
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
                              "$ref": "vars.subjectReferImages"
                            },
                            "as": "media",
                            "in": {
                              "type": "subject_refer_image",
                              "url": {
                                "$ref": "media.value"
                              },
                              "id": {
                                "$concat": [
                                  "subject_",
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
                      "skill": {
                        "$ref": "vars.skill"
                      },
                      "length": {
                        "$omitEmpty": {
                          "$if": {
                            "condition": {
                              "$eq": [
                                {
                                  "$ref": "vars.skill"
                                },
                                "ecommerce"
                              ]
                            },
                            "then": {
                              "$if": {
                                "condition": {
                                  "$ne": [
                                    {
                                      "$ref": "vars.length"
                                    },
                                    ""
                                  ]
                                },
                                "then": {
                                  "$ref": "vars.length"
                                },
                                "else": "medium"
                              }
                            },
                            "else": null
                          }
                        }
                      },
                      "resolution": {
                        "$ref": "vars.resolution"
                      }
                    },
                    "options": {
                      "callback_url": {
                        "$omitEmpty": {
                          "$ref": "request.providerOptions.kling-v4-image.callback_url"
                        }
                      },
                      "external_task_id": {
                        "$omitEmpty": {
                          "$ref": "request.providerOptions.kling-v4-image.external_task_id"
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
                              "$sortByOrder": {
                                "$ref": "request.images"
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
                        }
                      ]
                    },
                    "settings": {
                      "result_type": {
                        "$ref": "vars.resultType"
                      },
                      "n": {
                        "$omitEmpty": {
                          "$if": {
                            "condition": {
                              "$and": [
                                {
                                  "$ne": [
                                    {
                                      "$ref": "vars.resultType"
                                    },
                                    "series"
                                  ]
                                },
                                {
                                  "$gt": [
                                    {
                                      "$ref": "request.imageCount"
                                    },
                                    0
                                  ]
                                }
                              ]
                            },
                            "then": {
                              "$toInt": {
                                "$ref": "request.imageCount"
                              }
                            },
                            "else": null
                          }
                        }
                      },
                      "series_amount": {
                        "$omitEmpty": {
                          "$if": {
                            "condition": {
                              "$eq": [
                                {
                                  "$ref": "vars.resultType"
                                },
                                "series"
                              ]
                            },
                            "then": {
                              "$ref": "request.providerOptions.kling-v4-image.series_amount"
                            },
                            "else": null
                          }
                        }
                      },
                      "resolution": {
                        "$ref": "vars.resolution"
                      },
                      "aspect_ratio": {
                        "$if": {
                          "condition": {
                            "$in": [
                              {
                                "$ref": "vars.aspectRatio"
                              },
                              [
                                "16:9",
                                "9:16",
                                "1:1",
                                "4:3",
                                "3:4",
                                "3:2",
                                "2:3",
                                "21:9",
                                "auto"
                              ]
                            ]
                          },
                          "then": {
                            "$ref": "vars.aspectRatio"
                          },
                          "else": "auto"
                        }
                      }
                    },
                    "options": {
                      "callback_url": {
                        "$omitEmpty": {
                          "$ref": "request.providerOptions.kling-v4-image.callback_url"
                        }
                      },
                      "external_task_id": {
                        "$omitEmpty": {
                          "$ref": "request.providerOptions.kling-v4-image.external_task_id"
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
              },
              {
                "$coalesce": [
                  {
                    "$ref": "request.providerOptions.kling-v4-image.body"
                  },
                  {
                    "$ref": "request.providerOptions.kling-v4-image.extra_body"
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
          "images": {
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
                  "image"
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
