import {
  CreationOptional,
  DataTypes,
  InferAttributes,
  InferCreationAttributes,
  Model,
  Sequelize,
} from "sequelize";

export type AdminActivityType =
  | "Money"
  | "Account"
  | "Privacy"
  | "Content"
  | "Verification";

interface AdminActivityAttributes {
  id: string;
  actorId: string;
  type: AdminActivityType;
  what: string;
  on: string;
  note: string | null;
  targetType: string | null;
  targetId: string | null;
  createdAt: CreationOptional<Date>;
  updatedAt: CreationOptional<Date>;
}

export class AdminActivity
  extends Model<
    InferAttributes<AdminActivity>,
    InferCreationAttributes<AdminActivity>
  >
  implements AdminActivityAttributes
{
  declare id: CreationOptional<string>;
  declare actorId: string;
  declare type: AdminActivityType;
  declare what: string;
  declare on: string;
  declare note: string | null;
  declare targetType: string | null;
  declare targetId: string | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;
}

export default function initAdminActivity(sequelize: Sequelize) {
  AdminActivity.init(
    {
      id: {
        type: DataTypes.UUID,
        defaultValue: DataTypes.UUIDV4,
        allowNull: false,
        primaryKey: true,
      },
      actorId: {
        type: DataTypes.UUID,
        allowNull: false,
        references: { model: "Users", key: "id" },
      },
      type: {
        type: DataTypes.STRING(32),
        allowNull: false,
      },
      what: {
        type: DataTypes.STRING(500),
        allowNull: false,
      },
      on: {
        type: DataTypes.STRING(255),
        allowNull: false,
      },
      note: {
        type: DataTypes.STRING(500),
        allowNull: true,
      },
      targetType: {
        type: DataTypes.STRING(64),
        allowNull: true,
      },
      targetId: {
        type: DataTypes.STRING(64),
        allowNull: true,
      },
      createdAt: {
        type: DataTypes.DATE,
        allowNull: true,
      },
      updatedAt: {
        type: DataTypes.DATE,
        allowNull: true,
      },
    },
    {
      sequelize,
      modelName: "AdminActivity",
      tableName: "AdminActivities",
      timestamps: true,
      indexes: [
        { fields: ["actorId"] },
        { fields: ["type"] },
        { fields: ["createdAt"] },
      ],
    }
  );

  return AdminActivity;
}
