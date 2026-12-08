//! The same schemas advertised by tools/list are enforced before dispatch.
use serde_json::{Value, json};
use std::{collections::BTreeMap, sync::LazyLock};
pub const READ: &[&str] = &["list_lists", "list_tags", "search_tasks", "get_task"];
pub const WRITE: &[&str] = &[
    "create_tasks",
    "update_task",
    "set_task_completed",
    "create_list",
    "create_tag",
];

fn object(properties: Value, required: &[&str]) -> Value {
    json!({"type":"object","properties":properties,"required":required,"additionalProperties":false})
}
fn string() -> Value {
    json!({"type":"string","maxLength":65536})
}
fn id() -> Value {
    json!({"type":"string","minLength":1,"maxLength":256})
}
fn ids() -> Value {
    json!({"type":"array","items":id(),"uniqueItems":true})
}
fn bounded_ids() -> Value {
    let mut schema = ids();
    schema["maxItems"] = json!(1024);
    schema
}
fn nullable(shape: Value) -> Value {
    json!({"anyOf":[shape,{"type":"null"}]})
}

fn schema(tool: &str) -> Value {
    let time = object(json!({"at":string(),"timezone":id()}), &["at", "timezone"]);
    let date = object(json!({"date":id()}), &["date"]);
    let common = json!({"title":string(),"list_id":id(),"notes":string(),"priority":{"enum":["normal","important"]},
        "planned_date":nullable(id()),"due":{"anyOf":[time,date,{"type":"null"}]},"reminder":nullable(time)});
    let page = json!({"offset":{"type":"integer","minimum":0,"maximum":100000000},"limit":{"type":"integer","minimum":1,"maximum":200}});
    let pre = json!({"id":id(),"expected_version":id(),"idempotency_key":id()});
    let mut props = common.clone();
    match tool {
        "list_lists" | "list_tags" => object(page, &[]),
        "get_task" => object(json!({"id":id()}), &["id"]),
        "search_tasks" => {
            let mut fields = json!({"list_ids":bounded_ids(),"tag_ids":bounded_ids(),"tag_mode":{"enum":["any","all"]},
                "view":{"enum":["all","today","planned","important","unassigned","trash"]},"state":{"enum":["open","completed","all"]},
                "text":string(),"dimension":{"enum":["planned","due"]},"from":id(),"to":id(),"undated":{"type":"boolean"},
                "today":id(),"timezone":id(),"sort":{"enum":["created","manual","due"]}});
            fields
                .as_object_mut()
                .unwrap()
                .extend(page.as_object().unwrap().clone());
            object(fields, &[])
        }
        "create_tasks" => {
            props["tag_ids"] = bounded_ids();
            object(
                json!({"tasks":{"type":"array","minItems":1,"maxItems":50,"items":object(props,&["title","list_id"])},"idempotency_key":id()}),
                &["tasks", "idempotency_key"],
            )
        }
        "update_task" => {
            props
                .as_object_mut()
                .unwrap()
                .extend(pre.as_object().unwrap().clone());
            props["add_tags"] = bounded_ids();
            props["remove_tags"] = bounded_ids();
            object(props, &["id", "idempotency_key"])
        }
        "set_task_completed" => {
            let mut fields = pre;
            fields["completed"] = json!({"type":"boolean"});
            object(fields, &["id", "completed", "idempotency_key"])
        }
        "create_list" | "create_tag" => object(
            json!({"name":id(),"idempotency_key":id()}),
            &["name", "idempotency_key"],
        ),
        _ => unreachable!(),
    }
}
fn output_schema(name: &str) -> Value {
    let category = object(json!({"id":id(),"name":string()}), &["id", "name"]);
    let mut fields = json!({"id":id(),"list_id":id(),"tag_ids":ids(),"title":string(),"state":{"enum":["open","completed"]},
        "priority":{"enum":["normal","important"]},"due":{"type":["object","null"]},"planned_date":nullable(id()),"version":id()});
    let summary = object(
        fields.clone(),
        &[
            "id",
            "list_id",
            "tag_ids",
            "title",
            "state",
            "priority",
            "due",
            "planned_date",
            "version",
        ],
    );
    let paged = |field: &str, items: Value| {
        object(
            json!({(field):{"type":"array","items":items},"total":{"type":"integer"}}),
            &[field, "total"],
        )
    };
    match name {
        "list_lists" => paged("lists", category),
        "list_tags" => paged("tags", category),
        "search_tasks" => paged("tasks", summary),
        "get_task" => {
            fields.as_object_mut().unwrap().extend(json!({"notes":{"type":"string"},"reminder":{"type":["object","null"]},"deleted":{"type":"boolean"},
                "created_at":id(),"updated_at":id(),"completed_at":nullable(id()),"steps":{"type":"array","items":{"type":"object"}}}).as_object().unwrap().clone());
            object(
                fields,
                &[
                    "id",
                    "list_id",
                    "title",
                    "created_at",
                    "updated_at",
                    "version",
                ],
            )
        }
        _ => object(
            json!({"object_ids":bounded_ids(),"saved":{"const":"local"}}),
            &["object_ids", "saved"],
        ),
    }
}
pub struct Tool {
    pub descriptor: Value,
    pub validator: jsonschema::Validator,
}
pub static TOOLS: LazyLock<BTreeMap<&'static str, Tool>> = LazyLock::new(|| {
    let descriptions = [
        "List accessible lists with stable IDs.",
        "List accessible tags with stable IDs.",
        "Search tasks within the granted lists. Dates use the supplied timezone.",
        "Read one accessible task.",
        "Create one to fifty open tasks atomically. Retry with the same idempotency_key.",
        "Edit specified task fields. Null clears a date or reminder. Tags use add/remove.",
        "Explicitly complete or reopen a task.",
        "Create a workspace list.",
        "Create a workspace tag.",
    ];
    READ.iter().chain(WRITE).copied().zip(descriptions).map(|(name,description)|{
        let input=schema(name);
        let validator=jsonschema::validator_for(&input).expect("valid built-in schema");
        (name,Tool{descriptor:json!({"name":name,"description":description,"inputSchema":input,
            "outputSchema":output_schema(name),"annotations":{"readOnlyHint":READ.contains(&name)}}),validator})
    }).collect()
});
